// The run of one issue. A step is the code between two awaits, because a
// Durable Object can handle another event while it waits.
module issueJob {
  const RESTARTS: int
  const HUMAN_COMMITS: int
  const LABELS: int

  type State = {
    phase: str, kind: str, alarm: bool,
    // What the alarm handler does next. "idle" when it is not running.
    handler: str,
    approval: bool, change: str, saved: bool, fixAttempts: int,
    // Commits are numbers. 0 is no commit.
    next: int, head: int, lastCommit: int, checkout: int, headByHuman: bool, checks: str,
    container: bool, taskStarted: bool, github: bool, claude: bool,
    pendingComment: bool, restarts: int, humanCommits: int, labels: int,
    // Only for the invariants
    granted: bool, unapproved: bool, overwrote: bool
  }
  var s: State

  pure def end(x: State, keepApproval: bool): State = { ...x,
    phase: "done", saved: false, approval: keepApproval and x.approval, granted: false,
    container: false, claude: false, handler: "comment", pendingComment: true }

  action init = s' = {
    phase: "none", kind: "create", alarm: false, handler: "idle",
    approval: false, change: "none", saved: false, fixAttempts: 0,
    next: 1, head: 0, lastCommit: 0, checkout: 0, headByHuman: false, checks: "none",
    container: false, taskStarted: false, github: false, claude: false,
    pendingComment: false, restarts: 0, humanCommits: 0, labels: 0,
    granted: false, unapproved: false, overwrote: false }

  // Events from GitHub
  action labelAgent = all {
    s.labels < LABELS, Set("none", "done", "waiting").contains(s.phase),
    s' = { ...s, labels: s.labels + 1, phase: "queued", kind: "create", alarm: true, saved: false,
           fixAttempts: 0, head: 0, lastCommit: 0, headByHuman: false, checks: "none" } }
  action approve = all { not(s.approval),
    val x = { ...s, approval: true, granted: true }
    s' = if (s.phase == "waiting") { ...x, phase: "approved", alarm: true } else x }
  action withdrawApproval = all { s.approval,
    // Too late once the write to GitHub has started
    s' = { ...s, approval: false, granted: s.handler == "write" and s.granted } }
  action humanCommit = all { s.humanCommits < HUMAN_COMMITS, s.head > 0,
    s' = { ...s, humanCommits: s.humanCommits + 1, head: s.next, next: s.next + 1,
           headByHuman: true, checks: "running" } }
  action checksPass = all { s.checks == "running", s' = { ...s, checks: "passed" } }
  // Assumes that checks take longer than recording the commit
  action checksFail = all { s.checks == "running", s.handler != "recordCommit",
    val x = { ...s, checks: "failed" }
    s' = if (s.phase == "done" and s.head == s.lastCommit and s.fixAttempts < 2)
           { ...x, phase: "queued", kind: "fix", alarm: true, fixAttempts: s.fixAttempts + 1 }
         else x }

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
    s' = if (s.kind == "fix" and s.head != s.lastCommit) end(x, false) else { ...x, handler: "recordStart" } }
  action recordStart = all { s.handler == "recordStart", s' = { ...s, taskStarted: true, handler: "block" } }
  action blockGitHub = all { s.handler == "block", s' = { ...s, github: false, handler: "exec" } }
  action exec = all { s.handler == "exec",
    s' = { ...s, claude: true, phase: "working", alarm: true, handler: "idle" } }
  action collect = { nondet change = Set("none", "code", "dependencies").oneOf()
    all { s.handler == "collect",
      s' = { ...s, phase: "publishing", change: change, saved: change != "none",
             container: false, claude: false, handler: "publish" } } }
  action publish = all { s.handler == "publish",
    s' = if (s.change == "none") end(s, false)
         else if (s.change == "dependencies" and not(s.approval))
           { ...s, phase: "waiting", alarm: true, handler: "comment", pendingComment: true }
         else { ...s, handler: "write" } }
  action write = all { s.handler == "write",
    s' = if (s.kind == "fix" and s.head != s.checkout) end(s, false)
         else { ...s, head: s.next, next: s.next + 1, headByHuman: false, checks: "running", handler: "recordCommit",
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
    labelAgent, approve, withdrawApproval, humanCommit, checksPass, checksFail,
    wake, clone, recordStart, blockGitHub, exec, collect, publish, write, recordCommit,
    comment, stepFails, restart, reconnect }

  // The same transitions as `step`, only for generating traces. `any` picks each
  // of its branches equally often, so the groups keep approvals and failures
  // from crowding out the steps that lead to a pull request.
  action traceStep = any {
    any { wake, clone, recordStart, blockGitHub, exec, collect, publish, write, recordCommit, comment },
    any { wake, clone, recordStart, blockGitHub, exec, collect, publish, write, recordCommit, comment },
    any { wake, clone, recordStart, blockGitHub, exec, collect, publish, write, recordCommit, comment },
    any { labelAgent, checksPass, checksFail, checksFail },
    any { approve, withdrawApproval, humanCommit, stepFails, restart, reconnect } }

  // Dependency changes reach GitHub only after an approval.
  val approvalRequired = not(s.unapproved)
  val humanCommitsKept = not(s.overwrote)
  val fixLimit = s.fixAttempts <= 2
  val githubBlocked = s.claude implies not(s.github)
  // The person always learns that a run ended or needs an approval.
  val alwaysReported =
    (s.handler == "idle" and Set("done", "waiting").contains(s.phase) and s.pendingComment) implies s.alarm

  // False when the checks fail again after the last fix, which random traces
  // rarely reach. `quint run` looks for a trace to it. Commit 3 is the second
  // fix, after the pull request and the first fix.
  val noFailureAfterLastFix =
    not(s.labels == 1 and s.humanCommits == 0 and s.lastCommit == 3 and s.checks == "failed" and s.phase == "done")
}
module main { import issueJob(RESTARTS=2, HUMAN_COMMITS=1, LABELS=2).* }
// Higher limits, so that the traces do not run out of things to do
module traces { import issueJob(RESTARTS=4, HUMAN_COMMITS=2, LABELS=5).* }
