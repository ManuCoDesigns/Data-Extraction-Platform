"""Batch report: one page of facts for everything Xtrium gave us on one day, built from the platform's own data.

A batch is the group of sources pulled from Xtrium on the same day (Nairobi time), the same grouping the Process report uses.
Nothing here is typed in by hand: counts, blocked items, people and accuracy are all read when the report is opened."""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import case, func
from sqlalchemy.orm import Session

from app.models.all_models import (
    ClientQuestion, ExtractedRecord, ExtractionJob, QualityFinding, ReviewStatus, Source, SourceLinkCheck, SourceStatus, User,
)
from app.services import enh, observations as obs, quality as q, report_timing as rt

STAGES = [
    ("delivered", "Delivered"), ("ready_to_send", "Approved, not yet sent to Xtrium"), ("signoff", "Ready for sign-off"), ("peer_review", "In peer review"),
    ("needs_fixes", "Needs fixes"), ("extracting", "Extracting"), ("not_started", "Not started"), ("blocked", "Needs a decision"),
]
LINK_WHY = {"dead": "The link no longer opens", "blocked": "The site blocks automated access", "login": "The page needs a sign-in"}


def _aware(dt):
    return dt if dt is None or dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _stage(s: Source) -> str:
    st = s.status
    if st == SourceStatus.APPROVED:
        # Delivered means Xtrium has it. A source pulled from Xtrium that is approved but not yet accepted back is waiting to be sent.
        pulled = bool(getattr(s, "external_ref_id", None) or getattr(s, "external_system", None))
        return "delivered" if (s.xtrium_submitted_at or not pulled) else "ready_to_send"
    if st == SourceStatus.NOT_STARTED:
        return "not_started"
    if st == SourceStatus.EXTRACTING:
        return "extracting"
    if st in (SourceStatus.NEEDS_FIXES, SourceStatus.CHANGES_REQUESTED):
        return "needs_fixes"
    peers = list(s.peer_reviews or [])
    if peers and all(p.status == "submitted" for p in peers):
        return "signoff"
    return "peer_review"


def list_batches(srcs: list) -> list[dict]:
    pb = q.pull_batches(srcs)
    groups: dict = {}
    for s in srcs:
        b = pb.get(s.id)
        if not b:
            continue
        g = groups.setdefault(b["key"], {"key": b["key"], "label": b["label"], "date": b["date"], "sources": 0, "delivered": 0})
        g["sources"] += 1
        g["delivered"] += 1 if s.status == SourceStatus.APPROVED else 0
    return sorted(groups.values(), key=lambda g: (g["key"] == "other", g["date"]), reverse=False)


def category_of(s) -> str:
    """What the source is: the category on the source, or, when that is empty or Unclassified, the entity of the SOP Xtrium attached."""
    c = (getattr(s, "category", None) or "").strip()
    if c and c.lower() != "unclassified":
        return c
    saved = getattr(s, "xtrium_sop", None)
    saved = saved if isinstance(saved, dict) else {}
    sop = saved.get("sop") if isinstance(saved.get("sop"), dict) else {}
    meta = saved.get("meta") if isinstance(saved.get("meta"), dict) else {}
    return str(sop.get("entity") or meta.get("target_entity") or "").strip() or "Unclassified"


def _days(a, b):
    a, b = _aware(a), _aware(b)
    return round((b - a).total_seconds() / 86400, 1) if a and b else None


def _net_days(days, held_seconds):
    """Days with the time spent on hold taken out."""
    if days is None:
        return None
    return max(0.0, round(days - (held_seconds or 0) / 86400, 1))


def assemble(db: Session, user: User, srcs: list, key: str, sc: dict | None) -> dict:
    pb = q.pull_batches(srcs)
    mine = [s for s in srcs if (pb.get(s.id) or {}).get("key") == key]
    if not mine:
        raise HTTPException(status_code=404, detail="That batch has no sources you can see.")
    label, date = pb[mine[0].id]["label"], pb[mine[0].id]["date"]
    ids = [s.id for s in mine]
    now = enh.now_utc()

    # records per source (escalation-only placeholders are not data records)
    counts = {sid: [0, 0] for sid in ids}
    for sid, n, ok in (db.query(ExtractionJob.source_id, func.count(ExtractedRecord.id),
                                func.sum(case((ExtractedRecord.review_status == ReviewStatus.APPROVED, 1), else_=0)))
                       .join(ExtractedRecord, ExtractedRecord.job_id == ExtractionJob.id)
                       .filter(ExtractionJob.source_id.in_(ids), ExtractedRecord.is_escalation_only == False)  # noqa: E712
                       .group_by(ExtractionJob.source_id).all()):
        counts[sid] = [int(n or 0), int(ok or 0)]

    # A source escalated to Xtrium is not delivered, whatever its status here or whether it was reported: Xtrium has to decide.
    # Its records, accuracy and clock stay out of the delivered figures.
    esc = {sid for (sid,) in db.query(ExtractionJob.source_id).join(ExtractedRecord, ExtractedRecord.job_id == ExtractionJob.id)
           .filter(ExtractionJob.source_id.in_(ids), ExtractedRecord.is_escalation_only == True).distinct().all()}  # noqa: E712
    for (sid,) in (db.query(ExtractionJob.source_id).join(ExtractedRecord, ExtractedRecord.job_id == ExtractionJob.id)
                   .filter(ExtractionJob.source_id.in_(ids), ExtractedRecord.is_escalation_only == False, ExtractedRecord.review_status == ReviewStatus.ESCALATED).distinct().all()):  # noqa: E712
        if counts.get(sid, [0, 0])[1] == 0:
            esc.add(sid)
    for sid in esc:
        counts[sid] = [0, 0]

    # why a source is blocked
    blocked: dict = {}   # source_id -> {kind, reason}
    checks = {c.source_id: c for c in db.query(SourceLinkCheck).filter(SourceLinkCheck.source_id.in_(ids)).all()}
    for s in mine:
        c = checks.get(s.id)
        if s.status != SourceStatus.APPROVED and c and c.status in LINK_WHY:
            blocked[s.id] = {"kind": "link", "reason": LINK_WHY[c.status], "detail": c.detail}
    for sid, reason in (db.query(ExtractionJob.source_id, ExtractedRecord.escalation_reason)
                        .join(ExtractedRecord, ExtractedRecord.job_id == ExtractionJob.id)
                        .filter(ExtractionJob.source_id.in_(ids), ExtractedRecord.is_escalation_only == True).all()):  # noqa: E712
        src = next(x for x in mine if x.id == sid)
        # an escalation counts as open until Xtrium has accepted it back, even when it was approved here
        blocked[sid] = {"kind": "nodata", "reason": (reason or "No extractable data").strip(),
                        "detail": "Escalated to Xtrium: waiting for their decision" if src.status == SourceStatus.APPROVED else None}
    for sid in esc:
        blocked.setdefault(sid, {"kind": "nodata", "reason": "Escalated by the extractor", "detail": "Escalated to Xtrium: waiting for their decision"})
    asks = {}
    stuck = {}   # approved sources Xtrium cannot take yet: an open blocking item is tied to them
    for cq in db.query(ClientQuestion).filter(ClientQuestion.source_id.in_(ids), ClientQuestion.status == "open").all():
        asks.setdefault(cq.source_id, []).append(cq.question)
        if cq.blocks_clock:
            stuck.setdefault(cq.source_id, []).append(cq.question)
    for s in mine:
        if s.status == SourceStatus.APPROVED and not s.xtrium_submitted_at and s.id in stuck and s.id not in blocked:
            blocked[s.id] = {"kind": "xtrium", "reason": "Approved, but Xtrium cannot take it yet", "detail": " / ".join(stuck[s.id])[:420]}

    for s in mine:
        if s.id in asks and s.id not in blocked and s.status != SourceStatus.APPROVED:
            blocked[s.id] = {"kind": "question", "reason": "Waiting on the client", "detail": " / ".join(asks[s.id])[:200]}

    # what extractors and reviewers recorded: issues that block a source join the blocked list too
    obs_rows = obs.rows_for(db, ids)
    by_src: dict = {}
    for o in obs_rows:
        if o.kind != "none":
            by_src.setdefault(o.source_id, []).append(o)
    for s in mine:
        if s.status == SourceStatus.APPROVED or s.id in blocked:
            continue
        hard = [o for o in by_src.get(s.id, []) if obs.KINDS.get(o.kind, ("", "", False))[2]]
        if hard:
            top = hard[0]
            blocked[s.id] = {"kind": "observed", "reason": obs.LABEL.get(top.kind, top.kind), "detail": (top.note or "")[:120] or None, "group": obs.KINDS[top.kind][1]}

    names = {u.id: u.full_name for u in db.query(User).filter(User.id.in_({s.assigned_extractor_id for s in mine} | {p.user_id for s in mine for p in s.peer_reviews} | {s.assigned_reviewer_id for s in mine if s.assigned_reviewer_id})).all()}
    qrow = {r["source_id"]: r for r in (sc or {}).get("batches", [])}
    # peer reviewers who raised at least one finding on a source, whether or not they pressed Submit
    flagged: dict = {}
    for sid_, uid_ in db.query(QualityFinding.source_id, QualityFinding.raised_by).filter(QualityFinding.source_id.in_(ids), QualityFinding.origin == "reviewer").distinct().all():
        flagged.setdefault(sid_, set()).add(uid_)

    rows, stages = [], {k: 0 for k, _ in STAGES}
    from app.services import holds
    held_now = set(holds.held_since(db, ids))
    held_s = holds.held_seconds(db, mine)
    for s in mine:
        stage = "blocked" if s.id in blocked else _stage(s)
        stages[stage] += 1
        n, ok = counts[s.id]
        qr = qrow.get(s.id) or {}
        end = s.approved_at if s.status == SourceStatus.APPROVED else now
        rows.append({
            "source_id": s.id, "project_id": s.project_id, "name": s.name, "item_no": s.external_ref_id, "url": s.website_url,
            "type": s.type or (s.schema.name if s.schema else None), "category": category_of(s), "sop": ((s.xtrium_sop or {}).get("meta") or {}).get("sop_code"),
            "project": s.project.name if s.project else None, "stage": stage, "status": getattr(s.status, "value", s.status),
            "records": n, "approved": ok, "peers_done": sum(1 for p in s.peer_reviews if p.status == "submitted"), "peers_total": len(s.peer_reviews),
            "peers_flagged": len(flagged.get(s.id, set()) & {p.user_id for p in s.peer_reviews}), "pulled_at": s.created_at.isoformat() if s.created_at else None,
            "days": _net_days(_days(s.created_at, end), held_s.get(s.id)), "on_hold": s.id in held_now and s.status != SourceStatus.APPROVED,
            "submitted_to_xtrium": bool(s.xtrium_submitted_at) and s.id not in esc, "escalated": s.id in esc,
            "submissions": int(getattr(s, "xtrium_submit_count", 0) or 0) or (1 if s.xtrium_submitted_at else 0),
            "approved_at": s.approved_at.isoformat() if s.approved_at else None, "submitted_at": s.xtrium_submitted_at.isoformat() if s.xtrium_submitted_at else None,
            "fields": qr.get("fields"), "errors": qr.get("errors"), "errors_per_100": qr.get("errors_per_100"),
            "first_pass_accuracy": qr.get("first_pass_accuracy"), "final_accuracy": qr.get("final_accuracy"),
        })
    rows.sort(key=lambda r: ([k for k, _ in STAGES].index(r["stage"]), r["name"].lower()))

    total = len(mine)
    delivered = stages["delivered"]
    recs_total = sum(c[0] for c in counts.values())
    recs_ok = sum(c[1] for c in counts.values())
    done_days = [r["days"] for r in rows if r["stage"] == "delivered" and r["days"] is not None]
    waiting = [r for r in rows if r["stage"] != "delivered" and r["days"] is not None and not r.get("on_hold")]

    # blocked groups, each with what we need from the client or the team
    groups: dict = {}
    for s in mine:
        b = blocked.get(s.id)
        if b:
            need = {"link": "A corrected link, or OK to skip", "question": "An answer to the open questions", "xtrium": "Xtrium to fix the spec or tell us how to deliver", "observed": obs.NEED.get(b.get("group"), "A decision on this source")}.get(b["kind"], "Confirm there is nothing to extract, or a different source")
            g = groups.setdefault((b["kind"], b["reason"]), {"kind": b["kind"], "title": b["reason"], "need": need, "items": []})
            g["items"].append({"source_id": s.id, "project_id": s.project_id, "name": s.name, "item_no": s.external_ref_id, "detail": b["detail"]})
    blocked_groups = sorted(groups.values(), key=lambda g: -len(g["items"]))

    by_type: dict = {}
    for r in rows:
        t = by_type.setdefault(r["category"], {"type": r["category"], "total": 0, "delivered": 0})     # grouped by category, so the report says Organization or Material, not Unclassified
        t["total"] += 1
        t["delivered"] += 1 if r["stage"] == "delivered" else 0

    team = {"extractors": len({s.assigned_extractor_id for s in mine if s.assigned_extractor_id}),
            "reviewers": len({pr.user_id for s in mine for pr in s.peer_reviews}),
            "peer_done": sum(1 for s in mine for pr in s.peer_reviews if pr.status == "submitted"),
            "peer_total": sum(len(s.peer_reviews) for s in mine)}

    pull = next((p for p in (sc or {}).get("pulls", []) if p["key"] == key), None)
    quality = None
    if pull and pull.get("fields"):
        quality = {k: pull.get(k) for k in ("fields", "errors", "errors_per_100", "first_pass_accuracy", "final_accuracy", "caught_rate", "rework_rate", "audited")}
        if esc:     # work Xtrium has not accepted does not count towards accuracy
            rs_ = [qrow[s.id] for s in mine if s.id not in esc and s.id in qrow]
            if rs_:
                t_ = q._finish({**{k: sum((r.get(k) or 0) for r in rs_) for k in q._ZERO}, "sources": len(rs_)})
                quality = {k: t_.get(k) for k in quality}
            else:
                quality = None

    valid = total - stages["blocked"]   # sources pending client input are not counted against us
    pct = round(100 * delivered / valid) if valid > 0 else 0
    lines = [f"{delivered} of {valid} valid sources are delivered ({pct}%), with {recs_ok} approved records."]
    ready = stages["ready_to_send"]
    inflight = total - delivered - stages["blocked"] - ready
    if ready:
        lines.append(f"{ready} approved {'source is' if ready == 1 else 'sources are'} waiting to be sent back to Xtrium.")
    if inflight:
        lines.append(f"{inflight} {'source is' if inflight == 1 else 'sources are'} still moving through extraction and review.")
    if stages["blocked"]:
        lines.append(f"{stages['blocked']} {'source is' if stages['blocked'] == 1 else 'sources are'} blocked and need a decision.")
    if esc:
        lines.append(f"{len(esc)} {'source was' if len(esc) == 1 else 'sources were'} escalated to Xtrium, so {'it is' if len(esc) == 1 else 'they are'} not counted as delivered.")
    if done_days:
        lines.append(f"Delivered sources took {round(sum(done_days) / len(done_days), 1)} days on average from the pull.")
    if quality and quality["final_accuracy"] is not None:
        lines.append(f"Delivered data is {round(quality['final_accuracy'], 1):g}% accurate across {quality['fields']} checked fields.")

    pulled = [_aware(s.created_at) for s in mine if s.created_at]
    peers_all = [pr for s in mine for pr in s.peer_reviews]
    cards = []
    full_types = [x["type"] for x in by_type.values() if x["total"] and x["delivered"] == x["total"]]
    if total:
        cards.append({"title": f"{pct}% delivered", "text": f"{delivered} of {total} sources are approved and delivered, with {recs_ok} approved records."})
    if quality and quality["final_accuracy"] is not None:
        cards.append({"title": f"{round(quality['final_accuracy'], 1):g}% accurate", "text": f"Final accuracy across {quality['fields']} fields checked against the real sources."})
    if len(by_type) > 1 and full_types:
        cards.append({"title": f"{len(full_types)} {'type' if len(full_types) == 1 else 'types'} at 100%", "text": ", ".join(full_types[:3]) + (" are" if len(full_types) > 1 else " is") + " fully delivered."})
    if (delivered or ready) and any(r["submitted_to_xtrium"] for r in rows):
        n_sub = sum(1 for r in rows if r["submitted_to_xtrium"])
        cards.append({"title": f"{n_sub} sent to Xtrium", "text": f"{n_sub} of {delivered + ready} approved sources have been submitted back to Xtrium."})
    if peers_all:
        done = sum(1 for p in peers_all if p.status == "submitted")
        cards.append({"title": f"{done} of {len(peers_all)} peer reviews", "text": "Every source gets independent peer reviews before sign-off." if done == len(peers_all) else "Peer reviews submitted so far across this batch."})
    if done_days:
        cards.append({"title": f"{round(sum(done_days) / len(done_days), 1)} days average", "text": "From the pull to delivery, for the sources already delivered."})
    return {
        "key": key, "label": label, "date": date, "generated_at": now,
        "totals": {"sources": total, "delivered": delivered, "percent": pct, "records": recs_total, "records_approved": recs_ok, "approved": sum(1 for r in rows if r["status"] == "approved" and r["stage"] != "blocked"), "escalated": len(esc),
                   "blocked": stages["blocked"], "ready_to_send": ready, "on_hold": sum(1 for r in rows if r.get("on_hold")), "in_progress": inflight, "submitted_to_xtrium": sum(1 for r in rows if r["submitted_to_xtrium"]), "resubmitted": sum(1 for r in rows if r["submissions"] > 1)},
        "stages": [{"key": k, "label": l, "count": stages[k]} for k, l in STAGES],
        "by_type": sorted(by_type.values(), key=lambda t: -t["total"]),
        "blocked": blocked_groups, "sources": rows, "team": team,
        "observations": obs.counts(obs_rows), "observation_checks": {"done": sum(1 for s in mine for o in obs.who_owes(s, obs_rows) if o["done"]), "total": sum(len(obs.who_owes(s, obs_rows)) for s in mine)},
        "quality": quality, "highlights": lines, "cards": cards[:4], "projects": sorted({r["project"] for r in rows if r["project"]}),
        "sops": sorted({r["sop"] for r in rows if r["sop"]}),
        "timing": {"avg_days_delivered": round(sum(done_days) / len(done_days), 1) if done_days else None,
                   "longest_waiting_days": max((r["days"] for r in waiting), default=None),
                   "pulled_at": min(pulled).isoformat() if pulled else None},
    }


def engagement(db: Session, user: User, srcs: list, sc: dict | None, keys: list | None = None, scope: dict | None = None) -> dict:
    """The whole engagement across every batch: one phase per pull, SOP coverage, recurring problems, the platform in numbers
    and the latest batch in detail. Everything is read from the platform when the report is opened."""
    batches = list_batches(srcs)          # numbered on everything, so a batch keeps its number when a report covers only some of them
    if keys:
        batches = [b for b in batches if b["key"] in set(keys)]
    pb_all = q.pull_batches(srcs)
    scoped = [s for s in srcs if (pb_all.get(s.id) or {}).get("key") in {b["key"] for b in batches}]
    reps = [assemble(db, user, srcs, b["key"], sc) for b in batches]
    pulled = [r for r in reps if r["key"] != "other"]
    phases = []
    for r in reps:
        tp = sorted(r["by_type"], key=lambda x: -x["total"])
        phases.append({"key": r["key"], "label": r["label"], "date": r["date"], "sources": r["totals"]["sources"], "delivered": r["totals"]["delivered"],
                       "records": r["totals"]["records_approved"], "percent": r["totals"]["percent"], "blocked": r["totals"]["blocked"],
                       "status": "covered" if r["totals"]["sources"] == r["totals"]["delivered"] else "in_progress",
                       "types": [x["type"] for x in tp[:3]], "accuracy": (r["quality"] or {}).get("final_accuracy")})
    ids = [s.id for s in scoped]
    sop_total: dict = {}
    latest = pulled[-1] if pulled else (reps[-1] if reps else None)
    latest_ids = {x["source_id"] for x in latest["sources"]} if latest else set()
    earlier_sops = {x["sop"] for r in pulled[:-1] for x in r["sources"] if x["sop"]}
    for r in reps:
        for x in r["sources"]:
            code = x["sop"] or "No SOP saved"
            d = sop_total.setdefault(code, {"code": code, "total": 0, "delivered": 0, "new": False})
            d["total"] += 1
            d["delivered"] += 1 if x["stage"] == "delivered" else 0
    for code, d in sop_total.items():
        d["new"] = bool(latest and len(pulled) > 1 and code not in earlier_sops and code != "No SOP saved")
    by_sop = sorted(sop_total.values(), key=lambda d: (d["code"] == "No SOP saved", d["code"]))

    cat_tot: dict = {}
    for r in reps:
        for x in r["sources"]:
            d = cat_tot.setdefault(x["category"], {"category": x["category"], "total": 0, "delivered": 0, "records": 0})
            d["total"] += 1
            d["delivered"] += 1 if x["stage"] == "delivered" else 0
            d["records"] += x["approved"] or 0
    by_category = sorted(cat_tot.values(), key=lambda d: (d["category"] == "Unclassified", -d["total"], d["category"]))

    all_obs = obs.rows_for(db, ids)
    stage_tot: dict = {}
    for r in reps:
        for st in r["stages"]:
            stage_tot[st["key"]] = stage_tot.get(st["key"], 0) + st["count"]
    stages_all = [{"key": k, "label": l, "count": stage_tot.get(k, 0)} for k, l in STAGES]
    kinds: dict = {}
    merged: dict = {}
    for r in reps:
        for g in r["blocked"]:
            k = kinds.setdefault(g["kind"], {"kind": g["kind"], "count": 0, "examples": [], "reasons": {}})
            k["count"] += len(g["items"])
            k["reasons"][g["title"]] = k["reasons"].get(g["title"], 0) + len(g["items"])
            k["examples"] += [i["name"] for i in g["items"]][: max(0, 3 - len(k["examples"]))]
            m = merged.setdefault((g["kind"], g["title"]), {"kind": g["kind"], "title": g["title"], "need": g["need"], "items": []})
            m["items"] += [{**i, "batch": r["label"]} for i in g["items"]]

    pids = {s.project_id for s in scoped}
    qs = db.query(ClientQuestion).filter(ClientQuestion.project_id.in_(pids)).order_by(ClientQuestion.created_at).all() if pids else []
    topics: dict = {}
    for x in qs:
        tp = topics.setdefault(x.topic or "General", {"topic": x.topic or "General", "asked": 0, "answered": 0})
        tp["asked"] += 1
        tp["answered"] += 1 if x.status == "answered" else 0
    qa = {"topics": sorted(topics.values(), key=lambda z: -z["asked"]),
          "items": [{"topic": x.topic or "General", "question": x.question, "answer": x.answer, "status": x.status} for x in qs],
          "open": sum(1 for x in qs if x.status == "open"), "answered": sum(1 for x in qs if x.status == "answered")}
    peers = [p for s in scoped for p in s.peer_reviews]
    cum = (sc or {}).get("cumulative") or {}
    if keys:    # the project-wide figures would be wrong for part of the engagement: add up the batches that are in it
        qs_ = [r["quality"] for r in reps if r.get("quality") and r["quality"].get("fields")]
        f_ = sum(x["fields"] for x in qs_)
        def _w(k):
            return round(sum((x.get(k) or 0) * x["fields"] for x in qs_ if x.get(k) is not None) / f_, 1) if f_ else None
        e_ = sum((x.get("errors") or 0) for x in qs_)
        cum = {"fields": f_ or None, "errors": e_ if f_ else None, "final_accuracy": _w("final_accuracy"), "first_pass_accuracy": _w("first_pass_accuracy"),
               "errors_per_100": round(e_ / f_ * 100, 1) if f_ else None, "caught_rate": None}
    tot_sources = sum(p["sources"] for p in phases)
    tot_deliv = sum(p["delivered"] for p in phases)
    totals = {
        "sources": tot_sources, "delivered": tot_deliv, "batches": len(pulled), "batches_covered": sum(1 for p in phases if p["status"] == "covered" and p["key"] != "other"),
        "batches_open": sum(1 for p in phases if p["status"] != "covered" and p["key"] != "other"), "sops": len([c for c in sop_total if c != "No SOP saved"]),
        "records_approved": sum(p["records"] for p in phases), "approved": sum(r["totals"].get("approved", 0) for r in reps), "submitted": sum(r["totals"]["submitted_to_xtrium"] for r in reps), "resubmitted": sum(r["totals"].get("resubmitted", 0) for r in reps),
        "blocked": sum(p["blocked"] for p in phases), "escalated": sum(r["totals"].get("escalated", 0) for r in reps), "peer_done": sum(1 for p in peers if p.status == "submitted"), "peer_total": len(peers),
        "questions_asked": len(qs), "questions_answered": sum(1 for x in qs if x.status == "answered"),
        "fields": cum.get("fields"), "errors": cum.get("errors"), "final_accuracy": cum.get("final_accuracy"), "first_pass_accuracy": cum.get("first_pass_accuracy"),
        "errors_per_100": cum.get("errors_per_100"), "caught_rate": cum.get("caught_rate"),
    }
    by_key: dict = {}
    for s in scoped:
        k_ = (pb_all.get(s.id) or {}).get("key")
        if k_:
            by_key.setdefault(k_, []).append(s)
    views, n_ord = [], 0
    esc_ids = {x["source_id"] for r in reps for x in r["sources"] if x.get("escalated")}
    for r in reps:
        if r["key"] != "other":
            n_ord += 1
        sop_c: dict = {}
        for x in r["sources"]:
            c_ = x["sop"] or "No SOP saved"
            d_ = sop_c.setdefault(c_, {"code": c_, "total": 0, "delivered": 0})
            d_["total"] += 1
            d_["delivered"] += 1 if x["stage"] == "delivered" else 0
        views.append({**{k_: r[k_] for k_ in ("key", "label", "date", "totals", "stages", "by_type", "blocked", "sources", "quality", "highlights", "team", "timing")},
                      "ordinal": n_ord if r["key"] != "other" else None,
                      "sops": sorted(sop_c.values(), key=lambda d: (d["code"] == "No SOP saved", d["code"])), "times": rt.build(db, by_key.get(r["key"], []), esc_ids)})
    firsts = [r["timing"]["pulled_at"] for r in pulled if r["timing"]["pulled_at"]]
    nxt = []
    open_sources = tot_sources - tot_deliv
    if latest and latest["totals"]["sources"] - latest["totals"]["delivered"] - max(latest["totals"].get("escalated", 0), latest["totals"].get("blocked", 0)) > 0:
        _n = latest['totals']['sources'] - latest['totals']['delivered'] - max(latest['totals'].get('escalated', 0), latest['totals'].get('blocked', 0))
        _lv = next((v for v in reversed(views) if v["key"] == latest["key"]), None)
        _lab = f"{str((scope or {}).get('label', '')).split()[0]} batch {_lv['ordinal']}" if (scope or {}).get("kind") == "month" and _lv and _lv["ordinal"] else latest["label"]
        nxt.append({"title": "Complete the current batch", "text": f"Finish the {_n} remaining {'source' if _n == 1 else 'sources'} in {_lab}."})
    if esc_ids:
        nxt.append({"title": "Xtrium to decide on escalations", "text": f"{len(esc_ids)} {'source was' if len(esc_ids) == 1 else 'sources were'} escalated and {'is' if len(esc_ids) == 1 else 'are'} not counted as delivered. We need Xtrium to reassign, correct or remove {'it' if len(esc_ids) == 1 else 'them'}."})
    if totals["blocked"] - len(esc_ids) > 0:
        nxt.append({"title": "Clear what is blocked", "text": f"{totals['blocked'] - len(esc_ids)} {'source needs' if totals['blocked'] - len(esc_ids) == 1 else 'sources need'} a decision from the client or the team: a corrected link, an answer, or confirmation to skip."})
    _xt = sum(len(g["items"]) for g in merged.values() if g["kind"] == "xtrium")
    if _xt:
        nxt.insert(0, {"title": "Xtrium to unblock delivery", "text": f"{_xt} approved {'source cannot' if _xt == 1 else 'sources cannot'} be submitted until Xtrium fixes the record format or the contract it rejects. Each is listed with its reason."})
    if stage_tot.get("ready_to_send"):
        nxt.append({"title": "Send approved work to Xtrium", "text": f"{stage_tot['ready_to_send']} approved {'source has' if stage_tot['ready_to_send'] == 1 else 'sources have'} not been submitted back to Xtrium yet."})
    nxt.append({"title": "Keep the peer-review structure", "text": "Continue independent peer review and the sign-off step for every new assignment."})
    nxt.append({"title": "Check links first", "text": "Flag pages we cannot open before extraction starts, so no time is lost on them."})
    nxt.append({"title": "Share work evenly", "text": "New pulls are spread across the team the day they arrive."})
    return {
        "generated_at": enh.now_utc(), "projects": sorted({p for r in reps for p in r["projects"]}), "period_from": min(firsts) if firsts else None,
        "batches": views, "stages": stages_all, "by_category": by_category, "observations": obs.counts(all_obs), "qa": qa, "totals": totals, "phases": phases, "by_sop": by_sop, "challenges": sorted(kinds.values(), key=lambda k: -k["count"]),
        "blocked": sorted(merged.values(), key=lambda g: -len(g["items"])), "latest": latest, "next": nxt[:4], "open_sources": open_sources, "scope": scope or {"kind": "all", "label": "Whole engagement"},
        "timing": rt.build(db, scoped, esc_ids),
        "delivered_rows": sorted(({"name": x["name"], "project": x["project"], "item_no": x["item_no"], "records": x["approved"], "approved_at": x["approved_at"], "submitted_at": x["submitted_at"], "batch": r["label"]}
                                  for r in reps for x in r["sources"] if x["stage"] == "delivered"), key=lambda x: x["approved_at"] or "", reverse=True),
    }
