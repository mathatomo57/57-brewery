// The run of one issue. A step is the code between two awaits, because a
// Durable Object can handle another event while it waits.
module issueJob {
  const RESTARTS: int
  const HUMAN_COMMITS: int
  const LABELS: int

  type State = {
    // kind is "create", "fix", "review-check", or "review-fix"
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
    container: bool, taskStarted: bool, github: bool, claude: bool,
    pendingComment: bool, restarts: int, humanCommits: int, labels: int,
    // Only for the invariants
    granted: bool, unapproved: bool, overwrote: bool, unhandledFailure: bool, tasks: int
  }
  var s: State

  // The checks of the last commit failed, and the work that just ended did not
  // replace that commit.
  pure def needsFix(x: State): bool = and {
    x.failedCheck > 0, x.failedCheck == x.lastCommit, x.fixAttempts < 2,
    Set("review-check", "review-fix").contains(x.kind) implies Set(0, x.lastCommit).contains(x.reviewed) }
  pure def queueFix(x: State): State = { ...x, phase: "queued", kind: "fix", alarm: true,
    fixAttempts: x.fixAttempts + 1, failedCheck: 0, unhandledFailure: false }
  pure def queueReview(x: State): State =
    { ...x, phase: "queued", kind: "review-check", alarm: true, reviewed: 0, failedCheck: 0 }
  // What follows when a piece of work is over
  pure def continueRun(x: State): State =
    if (needsFix(x)) queueFix(x)
    else if (x.waitingReviews > 0) queueReview({ ...x, waitingReviews: x.waitingReviews - 1 })
    else { ...x, phase: "done", failedCheck: 0 }
  pure def end(x: State, keepApproval: bool): State = continueRun({ ...x,
    saved: false, approval: keepApproval and x.approval, granted: false,
    container: false, claude: false, handler: "comment", pendingComment: true })

  action init = s' = {
    phase: "none", kind: "create", alarm: false, handler: "idle",
    approval: false, change: "none", saved: false, fixAttempts: 0,
    reviews: 0, waitingReviews: 0, reviewed: 0, failedCheck: 0,
    next: 1, head: 0, lastCommit: 0, checkout: 0, headByHuman: false, checks: "none",
    container: false, taskStarted: false, github: false, claude: false,
    pendingComment: false, restarts: 0, humanCommits: 0, labels: 0,
    granted: false, unapproved: false, overwrote: false, unhandledFailure: false, tasks: 0 }

  // Events from GitHub
  action labelAgent = all {
    s.labels < LABELS, Set("none", "done", "waiting").contains(s.phase),
    s' = { ...s, labels: s.labels + 1, phase: "queued", kind: "create", alarm: true, saved: false,
           fixAttempts: 0, reviews: 0, waitingReviews: 0, reviewed: 0, failedCheck: 0,
           head: 0, lastCommit: 0, headByHuman: false, checks: "none",
           unhandledFailure: false, tasks: 0 } }
  action approve = all { not(s.approval),
    val x = { ...s, approval: true, granted: true }
    s' = if (s.phase == "waiting") { ...x, phase: "approved", alarm: true } else x }
  action withdrawApproval = all { s.approval,
    // Too late once the write to GitHub has started
    s' = { ...s, approval: false, granted: s.handler == "write" and s.granted } }
  action humanCommit = all { s.humanCommits < HUMAN_COMMITS, s.head > 0,
    s' = { ...s, humanCommits: s.humanCommits + 1, head: s.next, next: s.next + 1,
           headByHuman: true, checks: "running", unhandledFailure: false } }
  action checksPass = all { s.checks == "running", s' = { ...s, checks: "passed" } }
  // Assumes that checks take longer than recording the commit
  action checksFail = all { s.checks == "running", s.handler != "recordCommit",
    val isLast = s.head == s.lastCommit
    val x = { ...s, checks: "failed", unhandledFailure: isLast and s.fixAttempts < 2 }
    s' = if (not(isLast)) x
         else if (s.phase != "done") { ...x, failedCheck: s.head }
         else if (s.fixAttempts < 2) queueFix(x)
         else x }
  // A review over the limit only gets a comment.
  action submitReview = all { s.head > 0,
    s' = if (s.reviews >= 2) s
         else if (s.phase == "done") queueReview({ ...s, reviews: s.reviews + 1 })
         else { ...s, reviews: s.reviews + 1, waitingReviews: s.waitingReviews + 1 } }

  // The alarm handler
  action wake = all { s.handler == "idle", s.alarm,
    val x = { ...s, alarm: false }
    s' = if (s.pendingComment) { ...x, handler: "comment", alarm: s.phase != "done" }
         else if (s.phase == "queued") { ...x, phase: "starting", container: false, claude: false, handler: "clone" }
         else if (s.phase == "working") { ...x, handler: "collect" }
         else if (s.phase == "approved")
           (if (s.saved) { ...x, phase: "publishing", handler: "publish" } else end(x, true))
         // The approval deadline passed, or the previous alarm was interrupted.
         else if (Set("waiting", "starting", "publishing").contains(s.phase)) end(x, false)
         else x }
  action clone = all { s.handler == "clone",
    val x = { ...s, container: true, taskStarted: false, github: true, checkout: s.head }
    // Someone pushed to the pull request after the failure or the check of the review.
    val moved = or { s.kind == "fix" and s.head != s.lastCommit, s.kind == "review-fix" and s.head != s.reviewed }
    s' = if (moved) end({ ...x, failedCheck: 0, unhandledFailure: false }, false)
         else if (s.kind == "review-check") { ...x, reviewed: s.head, handler: "recordStart" }
         else { ...x, handler: "recordStart" } }
  // A review that says nothing about the code does not count.
  action skipReview = all { s.handler == "clone", s.kind == "review-check",
    s' = continueRun({ ...s, reviews: s.reviews - 1, handler: "idle" }) }
  action recordStart = all { s.handler == "recordStart", s' = { ...s, taskStarted: true, handler: "block" } }
  action blockGitHub = all { s.handler == "block", s' = { ...s, github: false, handler: "exec" } }
  action exec = all { s.handler == "exec",
    s' = { ...s, claude: true, phase: "working", alarm: true, handler: "idle", tasks: s.tasks + 1 } }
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
         else { ...s, head: s.next, next: s.next + 1, headByHuman: false, checks: "running", handler: "recordCommit",
                unhandledFailure: false,
                overwrote: s.overwrote or (s.headByHuman and s.checkout != s.head),
                unapproved: s.unapproved or (s.change == "dependencies" and not(s.granted)) } }
  action recordCommit = all { s.handler == "recordCommit",
    s' = end({ ...s, lastCommit: s.next - 1 }, false) }
  action comment = all { s.handler == "comment", s' = { ...s, handler: "idle", pendingComment: false } }
  action stepFails = all {
    Set("clone", "recordStart", "block", "exec", "collect", "write").contains(s.handler), s' = end(s, false) }

  // The interrupted alarm runs again.
  action restart = all { s.restarts < RESTARTS, s.handler != "idle",
    s' = { ...s, restarts: s.restarts + 1, handler: "idle", alarm: true } }
  // Any request to a running container sets its restrictions again.
  action reconnect = all { s.container, s.github == s.taskStarted, s' = { ...s, github: not(s.taskStarted) } }

  action step = any {
    labelAgent, approve, withdrawApproval, humanCommit, checksPass, checksFail, submitReview,
    wake, clone, skipReview, recordStart, blockGitHub, exec, collect, judgeReview, publish, write, recordCommit,
    comment, stepFails, restart, reconnect }

  // The same transitions as `step`, only for generating traces. `any` picks each
  // of its branches equally often, so the groups keep approvals and failures
  // from crowding out the steps that lead to a pull request.
  action traceStep = any {
    any { wake, clone, skipReview, recordStart, blockGitHub, exec, collect, judgeReview, publish, write, recordCommit, comment },
    any { wake, clone, recordStart, blockGitHub, exec, collect, judgeReview, publish, write, recordCommit, comment },
    any { wake, clone, recordStart, blockGitHub, exec, collect, judgeReview, publish, write, recordCommit, comment },
    any { labelAgent, checksPass, checksFail, checksFail, submitReview, submitReview },
    any { approve, withdrawApproval, humanCommit, stepFails, restart, reconnect } }

  // Only the transitions of a run without interruptions, to find a trace to a
  // late state quickly. Events arrive only when no work runs.
  action directStep = any {
    wake, clone, recordStart, blockGitHub, exec, collect, judgeReview, publish, write, recordCommit, comment,
    all { s.labels == 0, labelAgent },
    all { s.phase == "done", s.handler == "idle", not(s.alarm), s.checks == "running", any { checksFail, submitReview } } }

  // Dependency changes reach GitHub only after an approval.
  val approvalRequired = not(s.unapproved)
  val humanCommitsKept = not(s.overwrote)
  val fixLimit = s.fixAttempts <= 2
  val githubBlocked = s.claude implies not(s.github)
  // The person always learns that a run ended or needs an approval.
  val alwaysReported = (s.handler == "idle" and s.pendingComment) implies s.alarm
  val idleWhenDone = s.handler == "idle" and s.phase == "done"
  // A failure of the last commit leads to a fix while fixes are left.
  val failureHandled = idleWhenDone implies not(s.unhandledFailure)
  val reviewsHandled = idleWhenDone implies s.waitingReviews == 0
  val reviewLimit = s.reviews <= 2
  // Points are fixed only on the commit on which they were checked.
  val checkedCommitFixed = (s.claude and s.kind == "review-fix") implies s.checkout == s.reviewed
  // The first task and 2 fixes, and for each review a check, a fix, and 2 fixes
  val taskLimit = s.tasks <= 11

  // Each is false in a state that random traces rarely reach. `quint run` looks
  // for a trace to it.
  // The checks fail again after the last fix. Commit 3 is the second fix, after
  // the pull request and the first fix.
  val noFailureAfterLastFix =
    not(s.reviews == 0 and s.labels == 1 and s.humanCommits == 0 and s.lastCommit == 3 and s.checks == "failed" and s.phase == "done")
  // A review leads to a commit, whose checks fail, and a fix for them.
  val noFixAfterReview =
    not(s.reviews == 1 and s.labels == 1 and s.humanCommits == 0 and s.kind == "fix" and s.lastCommit == 3 and s.phase == "done")
}
module main { import issueJob(RESTARTS=2, HUMAN_COMMITS=1, LABELS=2).* }
// Higher limits, so that the traces do not run out of things to do
module traces { import issueJob(RESTARTS=4, HUMAN_COMMITS=2, LABELS=5).* }
