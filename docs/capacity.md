# How many judges does Round 1 need?

## Staffing 300 projects

For a two-hour Round 1 with six rooms of 50 projects, the model reached **one evaluation per project
with 18 active judges (3 per room)** and **two distinct judges per project with 30 active judges
(5 per room)**. Both thresholds held in all 2,000 seeded events with 3-minute demos and 1 minute
each for walking and notes. With 30 judges, 32% of projects reached three views on average across
the runs. Two-view coverage and depth of judging are different staffing targets.

| Average time per visit | Judges for every project to get ≥1 view | Events meeting ≥1 one judge below threshold | Judges for every project to get ≥2 views | Events meeting ≥2 one judge below threshold |
|---|---|---|---|---|
| 3-minute demo + 2 minutes | **18 (3 per room)**, 2,000/2,000 | 17 judges: 72/2,000 (3.60%) | **30 (5 per room)**, 2,000/2,000 | 29 judges: 5/2,000 (0.25%) |
| 3-minute demo + 3 minutes | **18 (3 per room)**, 2,000/2,000 | 17 judges: 0/2,000 (0.00%) | **36 (6 per room)**, 2,000/2,000 | 35 judges: 202/2,000 (10.10%) |
| 5-minute demo + 2 minutes | **24 (4 per room)**, 2,000/2,000 | 23 judges: 1,169/2,000 (58.45%) | **42 (7 per room)**, 2,000/2,000 | 41 judges: 936/2,000 (46.80%) |

These are the lowest tested counts to reach 95% of seeded events. Coverage is a whole-event
measure. A run passes only when the least-visited project in any room meets the target, and
each judge can add at most one completed evaluation per project. The model starts all 300 teams
present, assigns judges evenly across rooms and lets judges wait for a table to free up. It
counts only evaluations completed within the two-hour window.

For event planning, budget **six active judges per room plus relief judges** if the three-minute
demo limit is enforceable. With five-minute demos, budget at least seven active judges per room
plus relief judges. Use the actual room and path rosters and measured visit durations from the
rehearsal to confirm allocations. The model excludes judge no-shows, breaks, conflicts, outages
and recovery work. A perfect result in these runs is evidence for the modeled staffing, not an
event-day guarantee.

Run from `web/`. The sweeps above vary `--judges` by one. Use `--walk 1.5 --notes 1.5` for the
three-minute overhead case or `--demo 5` for five-minute demos.

```bash
for judges in 17 18 29 30; do
    ./node_modules/.bin/vite-node scripts/capacity-sim.ts -- --projects 300 --rooms 6 --judges "$judges" --window 120 --demo 3 --absent 0 --seeds 2000
done
```

Coverage self-check for two judges sharing two tables. Both must see both tables, including
waiting for a lease to release.

```bash
./node_modules/.bin/vite-node scripts/capacity-sim.ts -- --projects 2 --rooms 1 --judges 2 --absent 0 --seeds 200 |
    rg -F '| 120 min | 3 min | 2 | 200/200 (100.00%) | 200/200 (100.00%) |'
```

## Original 250-project model

The question from the 2026-11 systems meeting: last year had about 250 projects, a judging window of 1 to 2 hours,
and a few minutes of demo per project. How many judges cover every project with the least bias? (Last year's
estimate was 100 judges, or half the number of projects.)

**Short answer: about 40 judges for a 2-hour window with 3-minute demos, 60 with 5-minute demos.** 100 judges are
only needed if the window is 1 hour. Half the number of projects (125) is never needed.

## How it was measured

`web/scripts/capacity-sim.ts` uses the queue's coverage priority and the Gavel belief update. It
uses random coverage tie-breaks, simulated walking times and fixed team presence. The production
queue also accounts for actual table distances, changing team presence and deferrals. Check the
staffing estimates in the dry run (decision #23).

```bash
cd web
npx vite-node scripts/capacity-sim.ts                                   # the whole sweep below
npx vite-node scripts/capacity-sim.ts -- --judges 45 --window 105 --demo 4   # one setting
```

The made-up event:
- 250 projects in 6 rooms, with judges split evenly and staying in their room.
- A visit is about 1 minute of walking, the demo, and about 1 minute of notes and comparing. Times vary by about
  30% per visit.
- 5% of tables are empty, which costs the walk plus half a minute.
- Judges are noisy: they pick the truly better project with probability Φ(Δq / 0.6), and 10% of votes are coin
  flips.
- Each setting is averaged over 30 seeded runs. The whole sweep takes about 3 seconds.

## What the columns mean

- **Views:** evaluations per present project. "≥3 views" is the share of present projects that got
  3 or more. The queue prioritizes projects below two views. The separate all-project columns
  include absent projects, so those events can miss full coverage.
- **Top-3 recall:** of each room's true top 3, the share that ends up in the room's estimated top 3. That top 3
  becomes the Round 2 finalists.
- **Best in top 3:** how often each room's truly best project reaches Round 2 through the ranking. Nominations are a
  second way in that this does not count.

## November results (250 projects, 6 rooms)

| Window | Demo | Judges | Min views | Mean views | ≥3 views | Top-3 recall | Best in top 3 |
|---|---|---|---|---|---|---|---|
| 60 min | 3 min | 50 | 2.0 | 2.3 | 26% | 40% | 49% |
| 60 min | 3 min | 80 | 2.0 | 3.6 | 91% | 51% | 65% |
| 60 min | 3 min | 100 | 2.1 | 4.5 | 99% | 56% | 73% |
| 60 min | 5 min | 100 | 2.0 | 3.2 | 83% | 48% | 64% |
| 90 min | 3 min | 40 | 2.0 | 2.8 | 64% | 47% | 64% |
| 90 min | 3 min | 50 | 2.0 | 3.5 | 88% | 52% | 66% |
| 90 min | 3 min | 60 | 2.0 | 4.2 | 97% | 56% | 69% |
| 90 min | 5 min | 60 | 2.0 | 3.0 | 73% | 49% | 64% |
| 90 min | 5 min | 80 | 2.0 | 4.0 | 96% | 55% | 66% |
| 120 min | 3 min | 30 | 2.0 | 2.9 | 68% | 49% | 62% |
| **120 min** | **3 min** | **40** | 2.0 | 3.8 | **93%** | 54% | **72%** |
| 120 min | 3 min | 50 | 2.0 | 4.8 | 99% | 58% | 76% |
| 120 min | 3 min | 60 | 2.8 | 5.8 | 100% | 62% | 77% |
| 120 min | 5 min | 40 | 2.0 | 2.7 | 58% | 44% | 57% |
| 120 min | 5 min | 50 | 2.0 | 3.4 | 84% | 54% | 66% |
| **120 min** | **5 min** | **60** | 2.0 | 4.1 | **96%** | 58% | **77%** |
| 120 min | 5 min | 80 | 2.6 | 5.5 | 100% | 60% | 71% |

The original sweep used 20 to 100 judges and 60-, 90- and 120-minute windows. The simulator now
waits for leased tables to free up and reports whole-event coverage as well.

## What to take from it

- **The rule of thumb:** judges ≈ projects × 3.5 views × (demo + 2 min) ÷ window. For 250 projects, 3-minute demos
  and 2 hours, that is 250 × 3.5 × 5 ÷ 120 ≈ 36. Round up for no-shows and breaks: **about 40**.
- **Coverage stops being the problem at roughly 4 mean views.** Beyond that, extra judges buy ranking accuracy
  slowly. The best-in-top-3 rate goes from about 72% at 40 judges to about 77% at 60.
- **The window matters more than the head count.** Going from 1 to 2 hours halves the judges needed.
- **Keep demos short.** A 5-minute demo needs about 50% more judges than a 3-minute one for the same coverage.
- **Nominations close the gap.** About a quarter of the time a room's best project misses the room's top 3 through
  the ranking alone. A nomination from any judge still gets it to Round 2 (design doc §9), and admins can add
  finalists.
- **These numbers depend on the noise assumption.** With more careful judges (noise 0.4, 5% careless), top-3 recall
  rises about 8 points and best-in-top-3 about 5 (40 judges, 2 h, 3 min: 62% and 76%). Rerun with `--noise` and `--careless` when there is data from a dry run.

## Caveats

- Rooms are equal in size and judges are spread evenly. A room with fewer judges per project does worse, so staff
  should balance judges by room (the admin console's coverage view shows this live).
- Sponsor judges who skip their own track's projects are not modelled. Treat sponsor judges as about 80% of a
  general judge.
- Round 2 (deliberation) is not simulated. It re-ranks the finalists by Borda count among judges who saw them.
