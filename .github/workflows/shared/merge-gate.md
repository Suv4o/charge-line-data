---
# The merge gate, shared by the review workflows of charge-line-server, charge-line-app and charge-line-data (the
# same file in each). The reviewer sends one `review_verdict`; this job then runs .github/gate/gate.mjs from the BASE
# branch (never the pull request's copy), with the Charge Line Agent app's token and the Jev key, which the reviewer
# never sees. It runs after the review is posted and after threat detection: a flagged run skips it.
safe-outputs:
  jobs:
    review-verdict:
      description: >-
        Send your verdict on this pull request to the merge gate. Call it exactly once, after posting your review.
        The gate combines it with its own rules, the writer's Merge Danger call and a classifier to decide whether
        the pull request merges without the owner.
      runs-on: ubuntu-latest
      needs: safe_outputs
      permissions:
        contents: read
      output: "Verdict sent to the merge gate."
      inputs:
        door:
          description: "Your Merge Danger door, judged as if the change has shipped: two_way if a revert undoes everything it did; one_way if anything outlives a revert (stored or saved data or formats, something sent outward, something deleted, a permanent id, what was logged)."
          required: true
          type: choice
          options: [two_way, one_way]
        door_reason:
          description: "One or two sentences: why that door. Name what would or wouldn't outlive a revert."
          required: true
          type: string
        blast_radius:
          description: "Your blast radius if the change is wrong: tiny (one guarded edge case, or one value of one entry), contained (one screen, route, network or vehicle), wide (a shared path: app launch, every request, every network's prices, the planner's core), critical (money, privacy, car commands, security, users' data)."
          required: true
          type: choice
          options: [tiny, contained, wide, critical]
        blast_reason:
          description: "One or two sentences: what breaks, for whom, if the change is wrong."
          required: true
          type: string
        ramifications:
          description: "What could still happen after a revert, or if the change is wrong. Write 'none' if nothing."
          required: true
          type: string
        writer_call:
          description: "Compared with the writer's Merge Danger section in the pull request body: agrees (same door and blast radius), disagrees (either differs), no_claim (the body has no readable Merge Danger section)."
          required: true
          type: choice
          options: [agrees, disagrees, no_claim]
        findings:
          description: 'Your findings as a JSON array, [] if none: [{"severity": "blocker|major|minor|nit", "category": "correctness|security|privacy|tests|scope|data|other", "title": "one line"}]. blocker: would break users, data, security or privacy. major: the fix is wrong or incomplete, misses a case likely to matter, or the test does not prove it. minor and nit never block.'
          required: true
          type: string
          max-length: 20000
        tests:
          description: "For code: meaningful (a test fails without the fix and passes with it), weak (a test exists but wouldn't catch the fault), missing. For data: not_applicable."
          required: true
          type: choice
          options: [meaningful, weak, missing, not_applicable]
        scope:
          description: "only_the_fix if every change serves what the pull request says it does; beyond_the_fix otherwise."
          required: true
          type: choice
          options: [only_the_fix, beyond_the_fix]
        facts_confirmed:
          description: "For data: how many changed values you confirmed against a source you opened (a whole number). For code: 0."
          required: true
          type: string
        facts_unconfirmed:
          description: "For data: how many changed values you could not confirm, or found different from the source (a whole number). For code: 0."
          required: true
          type: string
        summary:
          description: "Two or three plain sentences: what the change does and whether it does it well. No code."
          required: true
          type: string
          max-length: 2000
      steps:
        - name: Check out the gate from the base branch (never the pull request's copy)
          uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
          with:
            ref: ${{ github.event.pull_request.base.sha }}
            sparse-checkout: .github/gate
            persist-credentials: false
        - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
          with:
            node-version: 24
        - name: Token for the Charge Line Agent app (merge, labels, the gate's comment)
          id: app-token
          uses: actions/create-github-app-token@64ab729a6294000f5aa4a4bc0b73d1f32bc45510 # v3.3.0
          with:
            client-id: ${{ vars.AGENT_APP_CLIENT_ID }}
            private-key: ${{ secrets.AGENT_APP_PRIVATE_KEY }}
            owner: ${{ github.repository_owner }}
            repositories: ${{ github.event.repository.name }}
            permission-contents: write
            permission-pull-requests: write
            permission-issues: write
            permission-checks: read
        - name: Merge gate
          env:
            GH_TOKEN: ${{ steps.app-token.outputs.token }}
            OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
            AUTO_MERGE: ${{ vars.AUTO_MERGE }}
            PR_NUMBER: ${{ github.event.pull_request.number }}
            HEAD_SHA: ${{ github.event.pull_request.head.sha }}
          run: node .github/gate/gate.mjs
---
