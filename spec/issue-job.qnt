// The run of one issue. A step is the code between two awaits, because a
// Durable Object can handle another event while it waits.
module issueJob {
  const RESTARTS: int
  const HUMAN_COMMITS: int
  const LABELS: int
  const MAIN_PUSHES: int
  // The limits of the factory. Lower ones have far fewer states to check.
  const FIXES: int
  const REVIEWS: int
  const MERGES: int

  type State = {
    // kind is "create", "fix", "review-check", "review-fix", or "merge"
    phase: str, kind: str, alarm: bool,
    // What the alarm handler does next. "idle" when it is not running.
    handler: str,
    approval: bool, change: str, saved: bool, fixAttempts: int,
    // Accepted reviews, how many of them still wait, and the commit on which the
    // points of the current one were checked
    reviews: int, waitingReviews: int, reviewed: int,
    // The commit whose checks failed while the factory was working
    failedCheck: int,
    // Commits are numbers. 0 is no commit.
    next: int, head: int, lastCommit: int, checkout: int, headByHuman: bool, checks: str,
    // The commit that the current handler made, and whether its first parent is
    // lastCommit. The response of GitHub has both.
    made: int, madeOnLast: bool,
    // main is a number that grows with each push. headMain is the newest main that
    // the pull request contains, and target is the main being merged.
    main: int, headMain: int, checkoutMain: int, target: int,
    // The parents of head, when it is a merge of main. Otherwise 0.
    headParent: int, headTarget: int,
    mergeWaiting: bool, mergeFixes: int, mergeStopped: bool,
    container: bool, taskStarted: bool, github: bool, claude: bool,
    pendingComment: bool, restarts: int, humanCommits: int, labels: int,
    // Only for the invariants
    granted: bool, unapproved: bool, overwrote: bool, unhandledFailure: bool, tasks: int,
    // The newest main is not merged, and a comment told the person so.
    mergeFailed: bool,
    // main was merged on top of a commit from a person that the factory had seen, or
    // such a commit was recorded as its own.
    tookHumanCommit: bool
  }
  var s: State

  // The checks of the last commit failed, and the work that just ended did not
  // replace that commit.
  pure def needsFix(x: State): bool = and {
    x.failedCheck > 0, x.failedCheck == x.lastCommit, x.fixAttempts < FIXES,
    Set("review-check", "review-fix").contains(x.kind) implies Set(0, x.lastCommit).contains(x.reviewed) }
  pure def queueFix(x: State): State = { ...x, phase: "queued", kind: "fix", alarm: true,
    fixAttempts: x.fixAttempts + 1, failedCheck: 0, unhandledFailure: false }
  pure def queueReview(x: State): State =
    { ...x, phase: "queued", kind: "review-check", alarm: true, reviewed: 0, failedCheck: 0 }
  // A clean merge needs no container, so "merging" is not one of the phases of a task.
  pure def startMerging(x: State): State = { ...x, phase: "merging", kind: "merge", alarm: true,
    mergeWaiting: false, target: 0, failedCheck: 0 }
  // Forgets what only the current work needs, so that there are fewer states to check
  pure def forget(x: State): State = { ...x, checkout: 0, checkoutMain: 0, change: "none",
    made: 0, madeOnLast: false, target: 0, taskStarted: false, github: false,
    headParent: if (x.head == x.lastCommit) 0 else x.headParent,
    headTarget: if (x.head == x.lastCommit) 0 else x.headTarget }
  // What follows when a piece of work is over
  pure def continueRun(x: State): State =
    if (needsFix(x)) queueFix(x)
    else if (x.waitingReviews > 0) queueReview({ ...x, waitingReviews: x.waitingReviews - 1 })
    else if (x.mergeWaiting and x.lastCommit > 0) startMerging(x)
    else { ...x, phase: "done", failedCheck: 0, reviewed: 0 }
  pure def end(x: State, keepApproval: bool): State = continueRun({ ...forget(x),
    saved: false, approval: keepApproval and x.approval, granted: false,
    container: false, claude: false, handler: "comment", pendingComment: true })

  pure def endMerging(x: State, report: bool): State = continueRun({ ...forget(x), alarm: true,
    handler: if (report) "comment" else "idle", pendingComment: report or x.pendingComment })

  action init = s' = {
    phase: "none", kind: "create", alarm: false, handler: "idle",
    approval: false, change: "none", saved: false, fixAttempts: 0,
    reviews: 0, waitingReviews: 0, reviewed: 0, failedCheck: 0,
    next: 1, head: 0, lastCommit: 0, checkout: 0, headByHuman: false, checks: "none",
    made: 0, madeOnLast: false, main: 1, headMain: 0, checkoutMain: 0, target: 0, headParent: 0, headTarget: 0,
    mergeWaiting: false, mergeFixes: 0, mergeStopped: false,
    container: false, taskStarted: false, github: false, claude: false,
    pendingComment: false, restarts: 0, humanCommits: 0, labels: 0,
    granted: false, unapproved: false, overwrote: false, unhandledFailure: false, tasks: 0, mergeFailed: false,
    tookHumanCommit: false }

  // Events from GitHub
  action labelAgent = all {
    s.labels < LABELS, Set("none", "done", "waiting").contains(s.phase),
    s' = { ...s, labels: s.labels + 1, phase: "queued", kind: "create", alarm: true, saved: false,
           fixAttempts: 0, reviews: 0, waitingReviews: 0, reviewed: 0, failedCheck: 0,
           head: 0, lastCommit: 0, headByHuman: false, checks: "none",
           headMain: 0, target: 0, headParent: 0, headTarget: 0,
           mergeWaiting: false, mergeFixes: 0, mergeStopped: false,
           unhandledFailure: false, tasks: 0, mergeFailed: false } }
  // GitHub reports the push to every open pull request of the factory.
  action pushMain = all { s.main <= MAIN_PUSHES,
    val x = { ...s, main: s.main + 1 }
    s' = if (s.head == 0 or s.lastCommit == 0 or s.mergeStopped) x
         else if (s.phase == "done") startMerging({ ...x, mergeFailed: false })
         else { ...x, mergeWaiting: true, mergeFailed: false } }
  action approve = all { not(s.approval),
    val x = { ...s, approval: true, granted: true }
    s' = if (s.phase == "waiting") { ...x, phase: "approved", alarm: true } else x }
  action withdrawApproval = all { s.approval,
    // Too late once the write to GitHub has started
    s' = { ...s, approval: false, granted: s.handler == "write" and s.granted } }
  action humanCommit = all { s.humanCommits < HUMAN_COMMITS, s.head > 0,
    s' = { ...s, humanCommits: s.humanCommits + 1, head: s.next, next: s.next + 1,
           headParent: 0, headTarget: 0,
           headByHuman: true, checks: "running", unhandledFailure: false } }
  action checksPass = all { s.checks == "running", s' = { ...s, checks: "passed" } }
  // Assumes that checks take longer than recording the commit
  action checksFail = all { s.checks == "running", not(Set("recordCommit", "recordMerge").contains(s.handler)),
    val isLast = s.head == s.lastCommit
    val x = { ...s, checks: "failed", unhandledFailure: isLast and s.fixAttempts < FIXES }
    s' = if (not(isLast)) x
         else if (s.phase != "done") { ...x, failedCheck: s.head }
         else if (s.fixAttempts < FIXES) queueFix(x)
         else x }
  // A review over the limit only gets a comment.
  action submitReview = all { s.head > 0,
    s' = if (s.reviews >= REVIEWS) s
         else if (s.phase == "done") queueReview({ ...s, reviews: s.reviews + 1 })
         else { ...s, reviews: s.reviews + 1, waitingReviews: s.waitingReviews + 1 } }

  // The alarm handler
  action wake = all { s.handler == "idle", s.alarm,
    val x = { ...s, alarm: false }
    s' = if (s.pendingComment) { ...x, handler: "comment", alarm: s.phase != "done" }
         else if (s.phase == "queued") { ...x, phase: "starting", container: false, claude: false, handler: "clone" }
         else if (s.phase == "working") { ...x, handler: "check" }
         // An interrupted merge starts again.
         else if (s.phase == "merging") { ...x, handler: "inspect" }
         else if (s.phase == "approved")
           (if (s.saved) { ...x, phase: "publishing", handler: "publish" } else end(x, true))
         // The approval deadline passed, or the previous alarm was interrupted.
         else if (Set("waiting", "starting", "publishing").contains(s.phase)) end(x, false)
         else x }
  action clone = all { s.handler == "clone",
    val x = { ...s, container: true, taskStarted: false, github: true, checkout: s.head, checkoutMain: s.main }
    // Someone pushed to the pull request after the failure or the check of the review.
    val moved = or { Set("fix", "merge").contains(s.kind) and s.head != s.lastCommit, s.kind == "review-fix" and s.head != s.reviewed }
    s' = if (moved) end({ ...x, failedCheck: 0, unhandledFailure: false }, false)
         else if (s.kind == "review-check") { ...x, reviewed: s.head, handler: "recordStart" }
         else { ...x, handler: "recordStart" } }
  // A review that says nothing about the code does not count.
  action skipReview = all { s.handler == "clone", s.kind == "review-check",
    s' = continueRun({ ...s, reviews: s.reviews - 1, handler: "idle" }) }
  // Looks at the pull request, and saves which main it is going to merge
  action inspect = all { s.handler == "inspect",
    s' = if (s.head == s.lastCommit) { ...s, target: s.main, handler: "merge",
           tookHumanCommit: s.tookHumanCommit or s.head != s.lastCommit }
         // The merge was made, but an interruption came before it was recorded.
         else if (s.target > 0 and s.headParent == s.lastCommit and s.headTarget == s.target)
           endMerging({ ...s, lastCommit: s.head }, false)
         // A person added a commit, so the failure of an older one does not matter.
         else endMerging({ ...s, failedCheck: 0 }, false) }
  // GitHub merges, whatever the head of the pull request is by now.
  action mergeMain = { nondet conflict = Set(true, false).oneOf()
    all { s.handler == "merge",
      s' = if (s.headMain >= s.target) endMerging(s, false)
           else if (not(conflict))
             { ...s, head: s.next, made: s.next, madeOnLast: s.head == s.lastCommit, next: s.next + 1, headMain: s.target,
               headParent: s.head, headTarget: s.target, headByHuman: false,
               checks: "running", unhandledFailure: false, handler: "recordMerge" }
           else if (s.mergeFixes >= MERGES)
             endMerging({ ...s, mergeWaiting: false, mergeStopped: true }, true)
           else { ...s, phase: "queued", alarm: true, handler: "idle", mergeFixes: s.mergeFixes + 1,
                  mergeFailed: true } } }
  // A commit on top of the one from a person is not recorded.
  action recordMerge = all { s.handler == "recordMerge",
    val x = { ...s, lastCommit: if (s.madeOnLast) s.made else s.lastCommit }
    s' = endMerging({ ...x, tookHumanCommit: x.tookHumanCommit or
      (x.lastCommit != s.lastCommit and not(s.madeOnLast)) }, false) }
  action recordStart = all { s.handler == "recordStart", s' = { ...s, taskStarted: true, handler: "block" } }
  action blockGitHub = all { s.handler == "block", s' = { ...s, github: false, handler: "exec" } }
  action exec = all { s.handler == "exec",
    s' = { ...s, claude: true, phase: "working", alarm: true, handler: "idle", tasks: s.tasks + 1 } }
  // The task still runs. The next alarm looks again.
  action taskRuns = all { s.handler == "check", s' = { ...s, alarm: true, handler: "idle" } }
  action taskEnds = all { s.handler == "check", s' = { ...s, claude: false, handler: "collect" } }
  // The task ran for too long. What it did is not used.
  action timeLimit = all { s.handler == "check", s' = { ...s, handler: "stop" } }
  action stopTask = all { s.handler == "stop", s' = end(s, false) }
  action collect = { nondet change = Set("none", "code", "dependencies").oneOf()
    all { s.handler == "collect", s.kind != "review-check",
      s' = { ...s, phase: "publishing", change: change, saved: change != "none",
             container: false, claude: false, handler: "publish" } } }
  // Another Claude decides which points of the review are right. Only those are
  // fixed, in a new container.
  action judgeReview = { nondet valid = Set(true, false).oneOf()
    all { s.handler == "collect", s.kind == "review-check",
      s' = if (valid)
             { ...s, phase: "queued", kind: "review-fix", fixAttempts: 0, alarm: true,
               container: false, claude: false, handler: "comment", pendingComment: true }
           else end(s, false) } }
  action publish = all { s.handler == "publish",
    s' = if (s.change == "none") end(s, false)
         else if (s.change == "dependencies" and not(s.approval))
           { ...s, phase: "waiting", alarm: true, handler: "comment", pendingComment: true }
         else { ...s, handler: "write" } }
  action write = all { s.handler == "write",
    s' = if (s.kind != "create" and s.head != s.checkout) end(s, false)
         else { ...s, head: s.next, made: s.next, next: s.next + 1,
                headMain: if (s.kind == "create") s.checkoutMain else if (s.kind == "merge") s.target else s.headMain,
                headParent: if (s.kind == "merge") s.checkout else 0,
                headTarget: if (s.kind == "merge") s.target else 0, headByHuman: false, checks: "running", handler: "recordCommit",
                unhandledFailure: false,
                overwrote: s.overwrote or (s.headByHuman and s.checkout != s.head),
                unapproved: s.unapproved or (s.change == "dependencies" and not(s.granted)) } }
  // main can have moved before the pull request existed, or while it had a commit
  // from a person.
  action recordCommit = all { s.handler == "recordCommit",
    s' = end({ ...s, lastCommit: s.made, mergeWaiting: not(s.mergeStopped), mergeFailed: s.kind != "merge" and s.mergeFailed }, false) }
  action comment = all { s.handler == "comment", s' = { ...s, handler: "idle", pendingComment: false } }
  action stepFails = all {
    Set("clone", "recordStart", "block", "exec", "collect", "write").contains(s.handler),
    s' = end(s, false) }
  action mergeFails = all { Set("inspect", "merge").contains(s.handler),
    s' = endMerging({ ...s, mergeFailed: true }, true) }

  // The interrupted alarm runs again.
  action restart = all { s.restarts < RESTARTS, s.handler != "idle",
    s' = { ...s, restarts: s.restarts + 1, handler: "idle", alarm: true } }
  // Any request to a running container sets its restrictions again.
  action reconnect = all { s.container, s.github == s.taskStarted, s' = { ...s, github: not(s.taskStarted) } }

  action step = any {
    labelAgent, approve, withdrawApproval, humanCommit, pushMain, checksPass, checksFail, submitReview,
    wake, inspect, mergeMain, recordMerge, mergeFails, clone, skipReview, recordStart, blockGitHub, exec, taskRuns, taskEnds, timeLimit, stopTask, collect, judgeReview, publish, write, recordCommit,
    comment, stepFails, restart, reconnect }

  // The same transitions as `step`, only for generating traces. `any` picks each
  // of its branches equally often, so the groups keep approvals and failures
  // from crowding out the steps that lead to a pull request.
  action traceStep = any {
    any { wake, inspect, mergeMain, recordMerge, clone, skipReview, recordStart, blockGitHub, exec, taskRuns, taskEnds, timeLimit, stopTask, collect, judgeReview, publish, write, recordCommit, comment },
    any { wake, inspect, mergeMain, recordMerge, clone, recordStart, blockGitHub, exec, taskEnds, collect, judgeReview, publish, write, recordCommit, comment },
    any { wake, inspect, mergeMain, recordMerge, clone, recordStart, blockGitHub, exec, taskEnds, collect, judgeReview, publish, write, recordCommit, comment },
    any { labelAgent, pushMain, pushMain, checksPass, checksFail, checksFail, submitReview, submitReview },
    any { approve, withdrawApproval, humanCommit, stepFails, mergeFails, restart, reconnect } }

  // Only the transitions of a run without interruptions, to find a trace to a
  // late state quickly. Events arrive only when no work runs.
  action directStep = any {
    wake, inspect, mergeMain, recordMerge, clone, recordStart, blockGitHub, exec, taskEnds, collect, judgeReview, publish, write,
    recordCommit, comment,
    all { s.labels == 0, labelAgent },
    all { s.phase == "done", s.handler == "idle", not(s.alarm), s.checks == "running", any { checksFail, submitReview, pushMain } } }

  // Dependency changes reach GitHub only after an approval.
  val approvalRequired = not(s.unapproved)
  val humanCommitsKept = not(s.overwrote)
  val fixLimit = s.fixAttempts <= FIXES
  val githubBlocked = s.claude implies not(s.github)
  // While a task runs, something always looks at it again, so that it cannot run
  // without a limit.
  val taskWatched = (s.handler == "idle" and s.phase == "working") implies s.alarm
  // The person always learns that a run ended or needs an approval.
  val alwaysReported = (s.handler == "idle" and s.pendingComment) implies s.alarm
  val idleWhenDone = s.handler == "idle" and s.phase == "done"
  // A failure of the last commit leads to a fix while fixes are left.
  val failureHandled = idleWhenDone implies not(s.unhandledFailure)
  val reviewsHandled = idleWhenDone implies s.waitingReviews == 0
  val reviewLimit = s.reviews <= REVIEWS
  // Points are fixed only on the commit on which they were checked.
  val checkedCommitFixed = (s.claude and s.kind == "review-fix") implies s.checkout == s.reviewed
  val humanCommitsNotTaken = not(s.tookHumanCommit)
  val mergeLimit = s.mergeFixes <= MERGES
  // A pull request without commits from a person has the newest main, unless a
  // comment said otherwise.
  val mainMerged = (idleWhenDone and s.lastCommit > 0 and s.head == s.lastCommit) implies
    or { s.headMain == s.main, s.mergeFailed, s.mergeStopped }
  // The first task and its fixes, for each review a check, a fix, and its fixes, and
  // the merges. With the limits of the code, this is 14.
  val taskLimit = s.tasks <= 1 + FIXES + REVIEWS * (2 + FIXES) + MERGES

  // Each is false in a state that random traces rarely reach. `quint run` looks
  // for a trace to it.
  // The checks fail again after the last fix. Commit 3 is the second fix, after
  // the pull request and the first fix.
  val noFailureAfterLastFix =
    not(s.reviews == 0 and s.main == 1 and s.labels == 1 and s.humanCommits == 0 and s.lastCommit == 3 and s.checks == "failed" and s.phase == "done")
  // A review leads to a commit, whose checks fail, and a fix for them.
  val noFixAfterReview =
    not(s.reviews == 1 and s.main == 1 and s.labels == 1 and s.humanCommits == 0 and s.kind == "fix" and s.lastCommit == 3 and s.phase == "done")
  // main is merged without a conflict.
  val noCleanMerge =
    not(s.main == 2 and s.headMain == 2 and s.mergeFixes == 0 and s.lastCommit == 2 and s.phase == "done")
  // Claude Code resolves a conflict.
  val noConflictResolved =
    not(s.headMain == 2 and s.mergeFixes == 1 and s.lastCommit == 2 and s.phase == "done")
  // There are too many conflicts.
  val noMergeLimit = not(s.mergeStopped)
}
module main { import issueJob(RESTARTS=1, HUMAN_COMMITS=1, LABELS=1, MAIN_PUSHES=1, FIXES=1, REVIEWS=1, MERGES=1).* }
// Lets main move often enough to reach the limit
module pushes { import issueJob(RESTARTS=0, HUMAN_COMMITS=0, LABELS=1, MAIN_PUSHES=3, FIXES=1, REVIEWS=1, MERGES=1).* }
// The limits of the code, and more events, so that the traces do not run out of things to do
module traces { import issueJob(RESTARTS=4, HUMAN_COMMITS=2, LABELS=5, MAIN_PUSHES=4, FIXES=2, REVIEWS=2, MERGES=3).* }
