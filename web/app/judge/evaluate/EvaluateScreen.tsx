"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import {
    ActionBar,
    Button,
    Card,
    Icon,
    DemoStatus,
    Disclosure,
    EnRoute,
    Garland,
    NominationPicker,
    NotesField,
    prefetchArt,
    ProjectHeader,
    SkipSheet,
    TableProgress,
    TimerBar,
    useSwapNavigate,
    Wayfinding,
    type DemoStatusValue,
} from "@/components"
import type { LocalDraft } from "@/lib/outbox"
import { webUrl } from "@/lib/format"
import { LEASE_SECONDS } from "@/lib/queue"
import { OLDER_NOTES, PROJECT_WRITE_STALE } from "@/lib/copy"
import {
    draftIsOlder,
    leaseLine,
    leaseMinutes,
    notesJoined,
    notesWithLines,
    notesWithout,
    nothingFromTalk,
    noteLeft,
    readDemo,
    saveDemo,
    savedCopy,
    SCAN_CLEAN_URL,
    showsTableTalk,
    unsavedCopy,
    walkedTooLong,
    withPrize,
    walkLabel,
    WALK_HINT,
    type LeftWhy,
    type SavedWhy,
} from "@/lib/judge-ui"
import type { Prize, Project, Room, SkipChoice, Visit } from "@/lib/api/types"
import {
    dropLocalDraft,
    dropOlderDraft,
    dropQueued,
    dropTalkDrafts,
    enqueueQuietly,
    flagStaleBuild,
    flagWrongJudge,
    knownProjectRevision,
    leaveForSignIn,
    localDraft,
    newClientId,
    noteTalkDropped,
    olderDraft,
    queuedItems,
    rememberProjectRevision,
    restampLocalDraft,
    saveLocalDraft,
    sendOrQueue,
    setLocalDraftAside,
    setTalkDraft,
    talkDraft,
} from "@/lib/offline"
import {
    evaluationInput,
    evaluationWrite,
    isNavigationError,
    isStaleBuild,
    sessionEnd,
    type OutboxWrite,
    type SessionEnd,
    type TalkDraft,
    type UnsavedWhy,
} from "@/lib/outbox"
import { dropSessions, existingSession, stopLive } from "@/lib/talk/registry"
import type { TalkSession, TalkState } from "@/lib/talk/session"
import type { TalkSeen } from "@/lib/talk/watch"
import {
    deferVisit,
    renewVisit,
    saveDraft,
    skipProject,
    submitEvaluation,
    type ActionResult,
} from "../actions"
import { FloorPlanSheet } from "../FloorPlan"
import { JudgeScreen } from "../JudgeScreen"
import { OlderNotesSheet, type Leaving } from "./OlderNotesSheet"
import { PositionLabel } from "../PositionLabel"
import { useJudgeToast } from "../JudgeToast"
import { sessionKV } from "../store"
import { TableTalkSection } from "../TableTalkSection"
import { MemoCue, TalkFollowUp } from "../TalkFollowUp"
import { useJudgeOutbox } from "../useJudgeOutbox"
import { LEAVING, useBusy } from "../useBusy"
import { useRoomWatch } from "../useRoomWatch"

export interface EvaluateScreenProps {
    project: Project
    /** The Visit lease for this table; renewed while this screen is open. */
    visit?: Visit
    room: Room
    /** The table's room when it is not the judge's own (a sponsor run): the map and directions use it. */
    tableRoom?: Room
    position: number
    estimatedTotal: number
    /** Prizes this project can be nominated for. */
    prizes: Prize[]
    /** Autosaved notes and nominations, restored after a reload or a trip to My notes. */
    draft?: { notes: string; nominations: string[]; revision?: number }
    /** Current compare-and-set revision for this judge and project. */
    projectRevision?: number
    secondsLeft: number
    totalSeconds: number
    initialToast?: string | null
    /** JudgeMe.talk: the event switch, Claude highlights and the recording cap. */
    talk?: { enabled: boolean; llm: boolean; maxSeconds: number }
    /** "fixture" on the mock API (no microphone), "mic" otherwise: only the server knows. */
    talkEngine?: "fixture" | "mic"
}

export function EvaluateScreen({
    project,
    visit,
    room,
    tableRoom,
    position,
    estimatedTotal,
    prizes,
    draft,
    projectRevision,
    secondsLeft,
    totalSeconds,
    initialToast,
    talk,
    talkEngine = "mic",
}: EvaluateScreenProps) {
    const router = useRouter()
    const go = useSwapNavigate()
    const toast = useJudgeToast()
    const { items, dead, scope } = useJudgeOutbox()
    const [atTable, setAtTable] = useState(
        () => visit?.phase === "at_table" || !!draft,
    )
    const [evaluationOpen, setEvaluationOpen] = useState(
        visit?.phase === "at_table",
    )
    const [notes, setNotes] = useState(draft?.notes ?? "")
    const [noms, setNoms] = useState<string[]>(draft?.nominations ?? [])
    /** Notes this phone kept that are older than the ones the server has: the judge adds or discards them. */
    const [older, setOlder] = useState<LocalDraft | null>(null)
    /** Submit or a skip for good was pressed while those are undecided: the sheet asks what becomes of them. */
    const [leaving, setLeaving] = useState<Leaving | null>(null)
    const [demo, setDemo] = useState<DemoStatusValue | null>(null)
    const [over, setOver] = useState(secondsLeft === 0)
    const [sheet, setSheet] = useState(false)
    const [map, setMap] = useState(false)
    const [editing, setEditing] = useState(false)
    // Local busy state, never useTransition: a transition stays pending while a hung server
    // action is still out, which would keep Skip and Submit disabled after the phone gave up on
    // it (SEND_TIMEOUT_MS) and saved the work, and after "Change".
    const [pending, start] = useBusy()
    const [leaseEnds, setLeaseEnds] = useState(() =>
        visit ? Date.parse(visit.leaseExpiresAt) : 0,
    )
    const [leaseLost, setLeaseLost] = useState(false)
    const [now, setNow] = useState<number | null>(null)
    // One clientId per evaluation of this project, so a double tap or a replay is a no-op. If
    // the content changes after a failed send, it gets a new id (the server refuses a reused id
    // with different content; an evaluation it already has is then edited, not dropped).
    const evalId = useRef(newClientId())
    const evalSent = useRef<string | null>(null)
    const notesRef = useRef(notes)
    const nomsRef = useRef(noms)
    const demoRef = useRef(demo)
    const projectRevisionRef = useRef(projectRevision ?? draft?.revision ?? 0)
    const staleHandled = useRef<string | null>(null)
    const talkRef = useRef<TalkSession | null>(null)
    // What the server has for this draft (as far as this screen knows), and whether the table
    // is finished (submitted or skipped): nothing is flushed after that.
    const savedDraft = useRef(
        JSON.stringify([draft?.notes ?? "", draft?.nominations ?? []]),
    )
    const finished = useRef(false)
    const lastActivity = useRef(0)
    const nomTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
    const judgeId = scope?.judgeId
    /**
     * Take the project revision an answer named. It only moves up (answers can arrive out of
     * order), except `exact`: a StaleWrite says where the server really is. It is also kept for the
     * whole page (rememberProjectRevision), because a save queued behind another goes out later
     * from the outbox, and the next edit has to start after it.
     */
    function adoptRevision(revision: unknown, exact = false) {
        if (
            typeof revision !== "number" ||
            !Number.isSafeInteger(revision) ||
            revision < 0
        )
            return
        projectRevisionRef.current = exact
            ? revision
            : Math.max(projectRevisionRef.current, revision)
        if (judgeId)
            rememberProjectRevision(judgeId, project.id, revision, exact)
    }
    /** What the next write expects: the newest revision any answer on this page named. */
    function currentRevision(): number {
        const known = judgeId
            ? knownProjectRevision(judgeId, project.id)
            : undefined
        return Math.max(projectRevisionRef.current, known ?? 0)
    }
    /**
     * Read the revision out of a server action's own answer, the moment it arrives (inside the
     * send, before the outbox lets go of it): an edit that follows straight after must not still
     * hold the old one.
     */
    function adoptReply(r: ActionResult<unknown> | undefined) {
        if (!r) return
        if (r.ok) {
            const data = r.data as
                | { revision?: unknown; evaluation?: { revision?: unknown } }
                | null
                | undefined
            const revision = data?.revision ?? data?.evaluation?.revision
            adoptRevision(revision)
            // This phone's own write: its draft is based on that revision now (draftIsOlder).
            if (scope) restampLocalDraft(scope, project.id, revision)
        } else if (r.code === "StaleWrite")
            adoptRevision(r.details?.revision, true)
    }
    const setTalk = useCallback((s: TalkSession | null) => {
        talkRef.current = s
    }, [])

    // The table's art that comes next (the waiting and finished screens' props, the stars) is
    // fetched once the first project is up, so those screens never show a broken box on bad Wi-Fi.
    useEffect(() => prefetchArt(), [])

    const showToast = toast.show

    useEffect(() => {
        // The page's own props only ever move it up: a later answer from a save is newer than
        // the props this render started from.
        adoptRevision(projectRevision ?? draft?.revision)
        // eslint-disable-next-line react-hooks/exhaustive-deps -- adoptRevision reads judgeId and the project
    }, [projectRevision, draft?.revision])

    const staleDead = dead.find(
        (d) =>
            "projectId" in d.item &&
            d.item.projectId === project.id &&
            d.code === "StaleWrite",
    )
    useEffect(() => {
        if (!staleDead || staleHandled.current === staleDead.item.clientId)
            return
        staleHandled.current = staleDead.item.clientId
        adoptRevision(staleDead.revision, true)
        evalId.current = newClientId()
        evalSent.current = null
        toast.show(PROJECT_WRITE_STALE, "danger")
        // eslint-disable-next-line react-hooks/exhaustive-deps -- adoptRevision reads judgeId and the project
    }, [staleDead, toast])

    function handleStaleWrite(
        details: Record<string, unknown> | undefined,
        clientId: string,
    ) {
        adoptRevision(details?.revision, true)
        staleHandled.current = clientId
        evalId.current = newClientId()
        evalSent.current = null
        toast.show(PROJECT_WRITE_STALE, "danger")
    }

    /**
     * The walk is over (the judge says they are at the table, or a check-in landed): a memo still
     * running stops here and keeps what was said. A memo is never taken at a table (the server
     * refuses it, 409 StillAtTable, and the mic would hear a team that never said yes), and the
     * red tag it leaves behind has no recorder on a screen without the memo card. Said in a toast.
     */
    const endWalk = useCallback(() => {
        if (!judgeId || !scope) return
        if (stopLive({ eventId: scope.eventId, judgeId }, { mode: "memo" }) > 0)
            showToast("Memo stopped. Review it after you leave this table.")
        // scope is identified by its two ids
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [judgeId, scope?.eventId, showToast])
    useEffect(() => {
        if (atTable) endWalk()
    }, [atTable, endWalk])

    // The toast the last screen left for this one ("Saved. Next table below."), then the URL is clean.
    // Keyed on the words, not on mount: in a production build the submit action's revalidatePath
    // re-renders this keyed screen for the next table first, and the push to ?toast=saved then
    // reaches the same instance with a new `initialToast`. The same words again (a refresh of the
    // page) are not a new toast.
    useEffect(() => {
        if (initialToast) showToast(initialToast)
        if (/[?&]toast=/.test(window.location.search))
            window.history.replaceState(null, "", SCAN_CLEAN_URL)
    }, [initialToast, showToast])

    // The demo tap kept for a reload.
    useEffect(() => {
        const kv = sessionKV()
        if (!kv || !judgeId || !scope) return
        const v = readDemo(kv, scope, project.id)
        if (v && v !== "unclear") {
            demoRef.current = v
            setDemo(v)
        }
        // scope is identified by judgeId
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [judgeId, project.id])

    // ── Lease: shown, renewed while open, and its loss is said out loud ──
    // The walk keeps its fixed lease. Opening the evaluation starts renewals.
    const renew = useCallback(async () => {
        if (!visit || !atTable || !judgeId || !navigator.onLine) return
        let r: ActionResult<Visit> | undefined
        try {
            r = await renewVisit(visit.id, judgeId, true)
        } catch (e) {
            if (isNavigationError(e)) throw e
            // An old page (a redeploy): the lease would silently stop renewing. Say so.
            if (isStaleBuild(e)) flagStaleBuild()
            return
        }
        if (!r) return
        if (r.ok) {
            setEvaluationOpen(r.data.phase === "at_table")
            setLeaseEnds(Date.parse(r.data.leaseExpiresAt))
            setNow(Date.now())
            setLeaseLost(false)
        } else if (r.code === "LeaseEnded") {
            setEvaluationOpen(false)
            setLeaseLost(true)
        } else if (r.code === "WrongJudge") flagWrongJudge(judgeId)
        else {
            // The session ended (answered as data): sign in again, unless this phone can't keep
            // what is on the screen, and then the alert says so.
            const end = sessionEnd(r)
            if (end && scope) leaveForSignIn(scope, end)
        }
    }, [visit, atTable, judgeId, scope])

    useEffect(() => {
        setNow(Date.now())
        const tick = setInterval(() => setNow(Date.now()), 30_000)
        return () => clearInterval(tick)
    }, [])
    useEffect(() => {
        if (!visit || !atTable) return
        // A reload late in the lease renews at once; then every 4 minutes and on wake-up.
        if (
            visit.phase === "en_route" ||
            leaseEnds - Date.now() < (LEASE_SECONDS * 1000) / 2
        )
            void renew()
        const t = setInterval(() => void renew(), LEASE_SECONDS * 1000 * 0.4)
        const onVisible = () => {
            if (document.visibilityState === "visible") void renew()
        }
        window.addEventListener("online", renew)
        document.addEventListener("visibilitychange", onVisible)
        return () => {
            clearInterval(t)
            window.removeEventListener("online", renew)
            document.removeEventListener("visibilitychange", onVisible)
        }
        // leaseEnds is read once per (re)arm, not tracked: every renew updates it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visit, atTable, renew])

    function touched() {
        // The first keystroke after a minute idle (e.g. a locked phone) renews the lease.
        const t = Date.now()
        if (t - lastActivity.current > 60_000) void renew()
        lastActivity.current = t
    }

    // ── Staff moved the judge: the old table is gone, load the new room ──
    const onMoved = useCallback(() => go("/judge/evaluate?toast=moved"), [go])
    useRoomWatch(room.id, onMoved)
    /** Where the table is: its own room on a sponsor run, else the judge's room. */
    const where = tableRoom ?? room

    // ── Saved on the phone: lock this table until it is sent, then load what's next ──
    const queuedHere = items.find(
        (i) =>
            (i.kind === "evaluation" ||
                i.kind === "skip" ||
                i.kind === "defer") &&
            i.projectId === project.id,
    )
    const wasQueued = useRef(false)
    useEffect(() => {
        if (queuedHere) wasQueued.current = true
        else if (wasQueued.current) {
            wasQueued.current = false
            router.refresh()
        }
    }, [queuedHere, router])
    const locked = !!queuedHere && !editing

    function draftWrite(text: string, n: string[]): OutboxWrite {
        return {
            kind: "draft",
            clientId: newClientId(),
            projectId: project.id,
            notes: text,
            nominations: n,
            revision: currentRevision(),
            createdAt: new Date().toISOString(),
            label: project.name,
        }
    }
    function queueDraft(text: string, n: string[]) {
        if (!scope) return
        enqueueQuietly(scope, draftWrite(text, n))
    }
    async function saveNow(text: string, n: string[]) {
        if (!scope) return
        const key = JSON.stringify([text, n])
        // A queued draft for this table is superseded: replaced in line, or dropped once this
        // one is saved (an older draft must never land after a newer one).
        const older = queuedItems(scope).find(
            (i) => i.kind === "draft" && i.projectId === project.id,
        )?.clientId
        const write = draftWrite(text, n)
        const d = await sendOrQueue(
            scope,
            write,
            async () => {
                const r = await saveDraft(
                    project.id,
                    text,
                    n,
                    scope.judgeId,
                    currentRevision(),
                )
                adoptReply(r)
                return r
            },
            older,
        )
        if (d.status === "refused") {
            if (d.code === "StaleWrite")
                handleStaleWrite(d.details, write.clientId)
            throw new Error(d.error)
        }
        // Neither sent nor kept: the field says "Not saved" and the text stays on screen.
        if (d.status === "unsaved")
            throw new Error(unsavedCopy(d.why, "Your notes", d.sessionEnd))
        if (d.status === "sent") adoptRevision(d.data?.revision)
        savedDraft.current = key
        if (d.status === "queued") return "local"
    }
    function keepLocal(text: string, n: string[]) {
        if (scope && !finished.current)
            saveLocalDraft(scope, project.id, text, n, currentRevision())
    }
    function onNotes(text: string) {
        notesRef.current = text
        setNotes(text)
        keepLocal(text, nomsRef.current)
        touched()
    }
    function onNoms(n: string[]) {
        nomsRef.current = n
        setNoms(n)
        keepLocal(notesRef.current, n)
        touched()
        clearTimeout(nomTimer.current)
        nomTimer.current = setTimeout(
            () => void saveNow(notesRef.current, n).catch(() => {}),
            700,
        )
    }
    /** The judge tapped Nominate on the prize Table talk suggested: the real chip toggles on (never off, never pre-selected). */
    function nominatePrize(name: string) {
        const n = withPrize(nomsRef.current, prizes, name)
        if (n) onNoms(n)
    }
    /** Table talk kept or removed highlights: their plain lines go into Private notes, or come out of it. */
    function notesFromTalk(add: string[], drop: string[]) {
        let text = notesRef.current
        if (drop.length) text = notesWithout(text, drop)
        if (add.length) text = notesWithLines(text, add)
        if (text === notesRef.current) return
        notesRef.current = text
        setNotes(text)
        keepLocal(text, nomsRef.current)
        touched()
        clearTimeout(nomTimer.current)
        nomTimer.current = setTimeout(
            () =>
                void saveNow(notesRef.current, nomsRef.current).catch(() => {}),
            700,
        )
    }
    /**
     * The judge keeps what this phone had: it goes under the saved notes (the field, the phone's
     * copy and the set-aside copy follow), and what the notes are now is returned.
     */
    function mergeOlder(): { notes: string; nominations: string[] } | null {
        if (!older || !scope) return null
        const text = notesJoined(notesRef.current, older.notes)
        const known = new Set(prizes.map((p) => p.id))
        const n = [
            ...new Set([
                ...nomsRef.current,
                ...older.nominations.filter((id) => known.has(id)),
            ]),
        ]
        dropOlderDraft(scope, project.id)
        setOlder(null)
        notesRef.current = text
        nomsRef.current = n
        setNotes(text)
        setNoms(n)
        keepLocal(text, n)
        touched()
        return { notes: text, nominations: n }
    }
    /** "Add them to my notes": the older words go under the saved ones, and that is saved. */
    function addOlder() {
        if (!mergeOlder()) return
        clearTimeout(nomTimer.current)
        nomTimer.current = setTimeout(
            () =>
                void saveNow(notesRef.current, nomsRef.current).catch(() => {}),
            700,
        )
    }
    function discardOlder() {
        if (scope) dropOlderDraft(scope, project.id)
        setOlder(null)
    }
    function onDemo(v: DemoStatusValue) {
        demoRef.current = v
        setDemo(v)
        const kv = sessionKV()
        if (kv && scope) saveDemo(kv, scope, project.id, v)
        touched()
    }

    // Restore what this phone has that the server may not (yet): a reload, or Back from My
    // notes before the last autosave landed.
    //
    // The phone's copy carries the revision it was typed on. If the server is past it and the
    // words differ, another tab or device saved since: sending it as the current revision would
    // replace those notes without a StaleWrite, so it is set aside (kept on the phone, shown above
    // the notes) and the judge adds it to the saved notes or discards it.
    const projectId = project.id
    useEffect(() => {
        if (!scope) return
        // A copy set aside earlier (a reload, Back from My notes) is still the judge's to decide.
        const aside = olderDraft(scope, projectId)
        if (aside) setOlder(aside)
        const local = localDraft(scope, projectId)
        if (!local) return
        adoptRevision(local.revision)
        const key = JSON.stringify([local.notes, local.nominations])
        const here = JSON.stringify([notesRef.current, nomsRef.current])
        if (key === here) {
            // The server has these very words. A copy the page queued as it closed (its save was
            // out, and landed) is stamped with the revision before that save: replayed, it would
            // be refused StaleWrite and kept as a dead letter for notes that are saved. It has
            // nothing left to say, so it goes; a copy with other words is the judge's work and stays.
            const spent = queuedItems(scope).find(
                (i) =>
                    i.kind === "draft" &&
                    i.projectId === projectId &&
                    JSON.stringify([i.notes, i.nominations]) === here,
            )
            if (spent) void dropQueued(scope, spent.clientId)
            return
        }
        const serverRevision = Math.max(
            projectRevision ?? 0,
            draft?.revision ?? 0,
        )
        if (
            draftIsOlder(local, {
                notes: notesRef.current,
                nominations: nomsRef.current,
                revision: serverRevision,
            })
        ) {
            // (a copy already set aside keeps its words: the two are put together, none is lost)
            const kept: LocalDraft = aside
                ? {
                      ...local,
                      notes: notesJoined(aside.notes, local.notes),
                      nominations: [
                          ...new Set([
                              ...aside.nominations,
                              ...local.nominations,
                          ]),
                      ],
                  }
                : local
            setLocalDraftAside(scope, projectId, kept)
            setOlder(kept)
            toast.show(OLDER_NOTES.toast, "warn")
            return
        }
        const ok = new Set(prizes.map((p) => p.id))
        const n = local.nominations.filter((id) => ok.has(id))
        notesRef.current = local.notes
        nomsRef.current = n
        setNotes(local.notes)
        setNoms(n)
        // The outbox may hold this table's draft already: the page queued the words as it was
        // hidden (a reload just after a keystroke), and the outbox replays that copy as this
        // screen opens. A send of the same words from here is a second write at the same revision:
        // one of the two is refused StaleWrite and kept as a dead letter ("1 item couldn't be
        // sent") for notes that are saved. So the outbox keeps the send. Words newer than its
        // copy take the copy's place in the queue (still no send of our own).
        const queued = queuedItems(scope).find(
            (i) => i.kind === "draft" && i.projectId === projectId,
        )
        if (queued && queued.kind === "draft") {
            const words = JSON.stringify([local.notes, n])
            if (words !== JSON.stringify([queued.notes, queued.nominations]))
                queueDraft(local.notes, n)
            // (kept on the phone for the outbox: leaving this screen queues nothing again)
            savedDraft.current = words
            return
        }
        void saveNow(local.notes, n).catch(() => {})
        // Once per table and judge.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId, judgeId])

    // Leaving within the autosave pause (My notes, Back, a reload) never loses an edit: what
    // the server hasn't confirmed goes into the outbox, which sends it from the next screen.
    const flushRef = useRef<() => void>(() => {})
    flushRef.current = () => {
        clearTimeout(nomTimer.current)
        if (finished.current || !scope) return
        const key = JSON.stringify([notesRef.current, nomsRef.current])
        if (key === savedDraft.current) return
        queueDraft(notesRef.current, nomsRef.current)
        savedDraft.current = key
    }
    useEffect(() => {
        const onHide = () => flushRef.current()
        window.addEventListener("pagehide", onHide)
        return () => {
            window.removeEventListener("pagehide", onHide)
            flushRef.current()
        }
    }, [])

    // ── Submit and skip ──
    function done() {
        finished.current = true
        clearTimeout(nomTimer.current)
        if (scope) {
            dropLocalDraft(scope, project.id)
            dropTalkDrafts(scope, project.id)
            const kv = sessionKV()
            if (kv) {
                saveDemo(kv, scope, project.id, null)
            }
        }
    }
    /**
     * The table is left (submitted or skipped): its Table talk session ends (the microphone is
     * already let go; the audio and the rows go with it), except a recording still waiting for a
     * connection or its highlights, which finishes in the page's memory. A memo is offered about a
     * table Table talk gave nothing at, for 15 minutes.
     */
    function leaveTalk(submitted: boolean, state: TalkState | null) {
        if (!scope) return
        const snap = talkRef.current?.getSnapshot()
        const why =
            submitted && talk?.enabled
                ? nothingFromTalk({
                      optedOut: !!project.recordingOptOut,
                      byName: false,
                      state: state ?? snap?.state,
                      items: snap?.items.length ?? 0,
                  })
                : null
        if (why !== "held") dropSessions(scope, project.id)
        if (why) rememberLeft(why)
    }
    /** This table is one to follow up for 15 minutes: a memo about it, or its recording still on the way. */
    function rememberLeft(why: LeftWhy) {
        const kv = sessionKV()
        if (scope && kv)
            noteLeft(kv, scope, {
                projectId: project.id,
                name: project.name,
                at: Date.now(),
                why,
                prizes: prizes.map((p) => ({ id: p.id, name: p.name })),
            })
    }
    /**
     * The evaluation was saved on the phone while Table talk still waited for a connection or its
     * highlights: the table stays open (Change), the session keeps going, and once the evaluation
     * has gone the recording is saved to it from the next screens.
     */
    function holdTalk(state: TalkState | null) {
        if (
            talk?.enabled &&
            (state === "offline-queued" || state === "processing")
        )
            rememberLeft("held")
    }
    /**
     * Saved on the phone (offline, unreachable, or another judge's session): no trailing draft,
     * the table locks. "Signed in as someone else" is said as an error, never as a success.
     */
    function savedOnPhone(why: SavedWhy, what: string) {
        clearTimeout(nomTimer.current)
        savedDraft.current = JSON.stringify([notesRef.current, nomsRef.current])
        setEditing(false)
        toast.show(
            savedCopy(why, what),
            why === "wrong-judge" ? "danger" : undefined,
        )
    }
    /**
     * Neither sent nor kept (the server is unreachable and this phone can't hold it): nothing is
     * saved, so nothing says "saved". The notes stay on screen, still editable; they are also in
     * the page's own memory until the judge taps again.
     */
    function notSaved(why: UnsavedWhy, what: string, end?: SessionEnd) {
        toast.show(unsavedCopy(why, what, end), "danger")
    }
    /**
     * The Submit button. With the older notes of this phone still undecided it asks first (the
     * sheet): the set-aside copy is the only place those words survive, and the table ending
     * clears it.
     */
    function onSubmit() {
        if (older) setLeaving({ kind: "submit" })
        else submit()
    }
    /**
     * Send the evaluation. `over`: the notes just put together from the sheet ("Add them and
     * submit"), which the state of this render does not hold yet.
     */
    function submit(over?: { notes: string; nominations: string[] }) {
        if (!scope) return
        const text = over?.notes ?? notes
        const list = over?.nominations ?? noms
        start(async () => {
            // Table talk first: a recording still going is stopped and its highlights waited for
            // (or its audio is waiting for a connection), so the evaluation carries what was
            // heard. This table's Table talk goes with the notes and nominations, on the online
            // call and in the outbox alike: the recording note, the kept highlights (an empty
            // list too), the demo tap and the transcript receipt that backs them (CONTRACT §2).
            // (The card may be gone because the event switch went off or the team opted out while a
            // recording was held: the session in the page's registry still has it.)
            const sess =
                talkRef.current ?? existingSession(scope, project.id, "table")
            const settledAs = sess ? await sess.settle() : null
            const sd: TalkDraft | undefined = sess?.getSnapshot().draft
            const tap = demoRef.current
            setTalkDraft(
                scope,
                project.id,
                sd
                    ? { ...sd, ...(tap ? { demoStatus: tap } : {}) }
                    : tap
                      ? { demoStatus: tap }
                      : null,
            )
            const talkNow = talkDraft(scope, project.id)
            const content = JSON.stringify([
                text,
                list,
                talkNow?.talkProof?.receipt ?? null,
                talkNow?.recording ?? null,
                talkNow?.highlights ?? null,
                talkNow?.demoStatus ?? null,
            ])
            if (evalSent.current != null && evalSent.current !== content)
                evalId.current = newClientId()
            evalSent.current = content
            const base = {
                clientId: evalId.current,
                projectId: project.id,
                notes: text,
                nominations: list,
                revision: currentRevision(),
            }
            const input = evaluationInput(base, talkNow)
            const replaces = queuedHere?.clientId
            // Online the server's clock stamps it (a fast phone clock can't make it look wrong);
            // saved for later, it carries the tap time.
            const write: OutboxWrite = evaluationWrite(
                base,
                talkNow,
                new Date().toISOString(),
                project.name,
            )
            const d = await sendOrQueue(
                scope,
                write,
                async () => {
                    const r = await submitEvaluation(input, scope.judgeId)
                    adoptReply(r)
                    return r
                },
                replaces,
            )
            if (d.status === "queued") {
                holdTalk(settledAs)
                return savedOnPhone(d.why, "Evaluation")
            }
            if (d.status === "unsaved")
                return notSaved(d.why, "Your evaluation", d.sessionEnd)
            if (d.status === "refused") {
                if (d.code === "StaleWrite") {
                    handleStaleWrite(d.details, evalId.current)
                    return
                }
                toast.show("Not sent. " + d.error, "danger")
                return
            }
            adoptRevision(d.data?.evaluation?.revision)
            // Saved, but the server may have left some Table talk out: say so (the notes stand).
            void noteTalkDropped(
                scope,
                evalId.current,
                d.data?.dropped,
                project.name,
            )
            done()
            leaveTalk(true, settledAs)
            const next = d.data?.next ?? "evaluate"
            go(
                next === "compare"
                    ? "/judge/compare"
                    : next === "done"
                      ? "/judge/done"
                      : "/judge/evaluate?toast=saved",
            )
            return LEAVING
        })
    }

    /**
     * `asked`: the judge has been asked about the older notes of this phone and chose to leave
     * without them. A skip that ends the table (every reason but "busy" and "can't find it", which
     * come back) clears the set-aside copy with it, so with that copy undecided it asks first.
     */
    function skip(reason: SkipChoice, note: string, asked = false) {
        setSheet(false)
        if (!scope) return
        if (older && !asked && reason !== "busy" && reason !== "cant-find") {
            setLeaving({ kind: "skip", reason, note })
            return
        }
        const createdAt = new Date().toISOString()
        const replaces = queuedHere?.clientId
        if (reason === "cant-find") {
            // Not a skip: the visit is deferred, staff are pinged, it comes back once later.
            if (!visit) {
                toast.show(
                    "This table isn’t held for you any more. Your next table loads now.",
                    "danger",
                )
                router.refresh()
                return
            }
            start(async () => {
                const d = await sendOrQueue(
                    scope,
                    {
                        kind: "defer",
                        clientId: newClientId(),
                        visitId: visit.id,
                        projectId: project.id,
                        createdAt,
                        label: project.name,
                    },
                    () => deferVisit(visit.id, scope.judgeId),
                    replaces,
                )
                if (d.status === "queued")
                    return savedOnPhone(d.why, "“Can’t find it”")
                if (d.status === "unsaved")
                    return notSaved(d.why, "“Can’t find it”", d.sessionEnd)
                if (d.status === "refused") {
                    toast.show("Not sent. " + d.error, "danger")
                    if (d.code === "LeaseEnded") router.refresh()
                    return
                }
                flushRef.current()
                dropSessions(scope, project.id)
                go("/judge/evaluate?toast=cant-find")
                router.refresh()
                return LEAVING
            })
            return
        }
        const input = {
            clientId: newClientId(),
            projectId: project.id,
            reason,
            note: note || undefined,
        }
        start(async () => {
            const d = await sendOrQueue(
                scope,
                { kind: "skip", ...input, createdAt, label: project.name },
                () => skipProject(input, scope.judgeId),
                replaces,
            )
            if (d.status === "queued") return savedOnPhone(d.why, "Skip")
            if (d.status === "unsaved")
                return notSaved(d.why, "Your skip", d.sessionEnd)
            if (d.status === "refused") {
                toast.show("Not sent. " + d.error, "danger")
                return
            }
            // "Busy" comes back to this judge: keep its draft. A final skip drops it.
            if (reason !== "busy") done()
            else flushRef.current()
            // The microphone is let go with the table, whatever the reason.
            dropSessions(scope, project.id)
            go(`/judge/evaluate?toast=${reason}`)
            router.refresh()
            return LEAVING
        })
    }

    const members = project.team.map((m) => m.name).join(", ")
    const pathLabel = project.path === "pro" ? "Pro" : "General"
    // The team typed these two addresses: only an http(s) one is ever a link (webUrl).
    const devpostHref = webUrl(project.devpostUrl)
    const repoHref = webUrl(project.repoUrl)
    // Screen readers hear the hold as a polite status that changes only at thresholds (held,
    // under 2 minutes), never every minute tick; the minutes are for the eyes.
    const lease = leaseLine(
        leaseMinutes(leaseEnds, now, LEASE_SECONDS),
        project.tableCode,
    )
    const lockedWhat =
        queuedHere?.kind === "skip"
            ? "Your skip"
            : queuedHere?.kind === "defer"
              ? "Your “can’t find it”"
              : "Your evaluation"
    const showTalk =
        !!scope && !!talk && showsTableTalk(talk, project.recordingOptOut)
    // What this page's Table talk was drawn with: the frame keeps the phone in step with the
    // server (a lock stops a recording on any screen) and refreshes the page when it changes.
    const seen: TalkSeen | undefined = talk
        ? {
              enabled: talk.enabled,
              llm: talk.llm,
              project: { id: project.id, optedOut: !!project.recordingOptOut },
          }
        : undefined
    const timer = (
        <TimerBar
            secondsLeft={secondsLeft}
            totalSeconds={totalSeconds}
            live
            onExpire={() => setOver(true)}
        />
    )
    const skipButton = !over && (
        <Button
            variant="ghost"
            icon="skip"
            settle
            settleKey={project.id}
            onClick={() => setSheet(true)}
            pending={pending}
        >
            Skip
        </Button>
    )

    const footer = locked ? (
        <ActionBar>
            <Button
                variant="secondary"
                size="lg"
                block
                onClick={() => {
                    evalId.current = newClientId()
                    setEditing(true)
                }}
            >
                Change
            </Button>
        </ActionBar>
    ) : !atTable ? (
        <ActionBar>
            {skipButton}
            <Button
                size="lg"
                iconRight="arrow"
                block={over}
                settle
                settleKey={project.id}
                pending={pending}
                onClick={() => {
                    endWalk()
                    setAtTable(true)
                }}
            >
                Open evaluation
            </Button>
        </ActionBar>
    ) : (
        <ActionBar>
            {skipButton}
            <Button
                size="lg"
                iconRight="arrow"
                block={over}
                settle
                settleKey={project.id}
                onClick={onSubmit}
                loading={pending}
            >
                {pending
                    ? "Sending…"
                    : over
                      ? "Submit final evaluation"
                      : "Submit evaluation"}
            </Button>
        </ActionBar>
    )

    const skipSheet = sheet && (
        <SkipSheet
            project={project.name}
            onCancel={() => setSheet(false)}
            onSkip={skip}
        />
    )
    const floor = map && (
        <FloorPlanSheet
            room={where}
            table={project.tableCode}
            onClose={() => setMap(false)}
        />
    )
    const leaveSheet = leaving && older && (
        <OlderNotesSheet
            kind={leaving.kind}
            project={project.name}
            older={older}
            prizes={prizes}
            onBack={() => setLeaving(null)}
            onAdd={() => {
                setLeaving(null)
                submit(mergeOlder() ?? undefined)
            }}
            onLeave={() => {
                setLeaving(null)
                if (leaving.kind === "skip")
                    skip(leaving.reason, leaving.note, true)
                else submit()
            }}
        />
    )

    if (!atTable)
        return (
            <JudgeScreen
                screenKey={`enroute${project.id}`}
                announce={`Head to table ${project.tableCode}, ${project.name}.`}
                timer={timer}
                footer={footer}
                notesFrom="evaluate"
                talkSeen={seen}
            >
                {/* The part of the walk screen that has to be seen first. A memo card (below) starts
                    after it, never half under the bar (judge.css). */}
                <div className="gj-fold">
                    <TableProgress
                        tone="plaque"
                        done={Math.max(0, position - 1)}
                        total={Math.max(estimatedTotal, position)}
                        current
                        label={
                            <>
                                {"Next table · "}
                                <PositionLabel
                                    position={position}
                                    total={estimatedTotal}
                                />
                            </>
                        }
                    />
                    {scope && talk && <MemoCue scope={scope} talk={talk} />}
                    <h1 className="gv-sr">{`Head to Table ${project.tableCode} in Room ${where.id}: ${project.name}.`}</h1>
                    <EnRoute
                        table={project.tableCode}
                        room={where.id}
                        label={walkLabel(where)}
                        hint={WALK_HINT}
                        project={{ name: project.name, team: project.team }}
                        lost={now != null && walkedTooLong(visit, now)}
                        onMap={() => setMap(true)}
                        mapHref={where.mapUrl}
                        onAskStaff={() => skip("cant-find", "")}
                    />
                </div>
                {scope && talk && (
                    <TalkFollowUp
                        scope={scope}
                        talk={talk}
                        engine={talkEngine}
                    />
                )}
                {skipSheet}
                {leaveSheet}
                {floor}
            </JudgeScreen>
        )

    return (
        <JudgeScreen
            screenKey={`evaluate${project.id}`}
            announce={`Now judging ${project.name}, table ${project.tableCode}.`}
            timer={timer}
            footer={footer}
            notesFrom="evaluate"
            talkSeen={seen}
        >
            <Wayfinding
                room={where.id}
                table={project.tableCode}
                label={
                    <PositionLabel position={position} total={estimatedTotal} />
                }
                onMap={() => setMap(true)}
                mapHref={where.mapUrl}
            />
            {leaseLost ? (
                <div className="gv-alert gv-alert--warn" role="alert">
                    <div>
                        Another judge may be sent to this table. Finish your
                        notes and submit, or skip.
                    </div>
                </div>
            ) : (
                lease && (
                    <div className="gj-count" role="status">
                        <span aria-hidden>{lease.shown}</span>
                        <span className="gv-sr">{lease.said}</span>
                    </div>
                )
            )}
            {locked ? (
                <>
                    <ProjectHeader
                        as="h1"
                        name={project.name}
                        path={project.path}
                        table={project.tableCode}
                        room={project.room}
                        tracks={project.tracks}
                        tagline={project.tagline}
                        eyebrow="Now judging"
                        showLocation={false}
                    />
                    <Card title="Saved on this phone" icon="check">
                        <p className="gj-p">
                            {`${lockedWhat} for ${project.name} (${project.tableCode}) sends as soon as the connection works. Your next table loads then.`}
                        </p>
                    </Card>
                </>
            ) : (
                <>
                    <ProjectHeader
                        as="h1"
                        name={project.name}
                        path={project.path}
                        table={project.tableCode}
                        room={project.room}
                        tracks={project.tracks}
                        tagline={project.tagline}
                        eyebrow="Now judging"
                        showLocation={false}
                    />
                    <div className="gv-disclosures">
                        <Disclosure icon="doc" title="Devpost description">
                            {project.description}
                            {devpostHref && (
                                <>
                                    {" "}
                                    <a
                                        className="gv-link gv-link--block"
                                        href={devpostHref}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    >
                                        Open on Devpost
                                    </a>
                                </>
                            )}
                        </Disclosure>
                        <Disclosure
                            icon="users"
                            title="Team"
                            meta={`${project.team.length} · ${pathLabel}`}
                        >
                            {members}
                        </Disclosure>
                        <Disclosure
                            icon="code"
                            title="GitHub repository"
                            meta={
                                project.commits != null
                                    ? `${project.commits} commits`
                                    : undefined
                            }
                        >
                            {repoHref ? (
                                <a
                                    className="gv-link gv-link--block"
                                    href={repoHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    {project.repoUrl.replace(
                                        /^https?:\/\//,
                                        "",
                                    )}
                                </a>
                            ) : (
                                // Not an http(s) address (a team typed it freely): shown, never linked.
                                project.repoUrl
                            )}
                        </Disclosure>
                    </div>
                    <Garland />
                    {showTalk && scope && talk ? (
                        <TableTalkSection
                            scope={scope}
                            projectId={project.id}
                            projectName={project.name}
                            talk={talk}
                            evaluationOpen={evaluationOpen}
                            optedOut={!!project.recordingOptOut}
                            preConsented={!!project.recordingConsent}
                            engine={talkEngine}
                            notes={() => notesRef.current}
                            demo={demo}
                            onDemo={onDemo}
                            onSession={setTalk}
                            onNominate={nominatePrize}
                            onNotesLines={notesFromTalk}
                        />
                    ) : (
                        <DemoStatus value={demo} onChange={onDemo} />
                    )}
                    {older && (
                        <div
                            className="gv-alert gv-alert--warn"
                            role="group"
                            aria-label="Older notes on this phone"
                        >
                            <Icon name="alert" size={18} />
                            <div className="gv-stack">
                                <div>
                                    <b>{OLDER_NOTES.title}</b>
                                    <p>{OLDER_NOTES.body(project.name)}</p>
                                    <p className="gj-older">
                                        {older.notes || OLDER_NOTES.noWords}
                                    </p>
                                    {older.nominations.length > 0 && (
                                        <p>
                                            {"Nominated on this phone: " +
                                                prizes
                                                    .filter((p) =>
                                                        older.nominations.includes(
                                                            p.id,
                                                        ),
                                                    )
                                                    .map((p) => p.name)
                                                    .join(", ")}
                                        </p>
                                    )}
                                </div>
                                <Button
                                    variant="secondary"
                                    size="lg"
                                    onClick={addOlder}
                                >
                                    {OLDER_NOTES.add}
                                </Button>
                                <Button
                                    variant="ghost"
                                    size="lg"
                                    onClick={discardOlder}
                                >
                                    {OLDER_NOTES.discard}
                                </Button>
                            </div>
                        </div>
                    )}
                    <NotesField
                        value={notes}
                        onChange={onNotes}
                        onSave={(text) => saveNow(text, nomsRef.current)}
                    />
                    <NominationPicker
                        prizes={prizes.map((p) => ({ id: p.id, name: p.name }))}
                        value={noms}
                        onChange={onNoms}
                        hint="Nominate only standouts. About 1 in 5 projects per prize."
                    />
                </>
            )}
            {skipSheet}
            {leaveSheet}
            {floor}
        </JudgeScreen>
    )
}
