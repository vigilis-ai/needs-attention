// What a notice says about a refused call, and when it may offer text that approves it.
import { expect, test } from 'claude-code/testing'
import { describeRefusal, isAboutRefusal, pushSource, wasRefused } from '../hooks/refusal.ts'

const bash = (command: string, description = '', extra: Record<string, unknown> = {}, target?: { commit?: string; url: string }) =>
  describeRefusal({ tool: 'Bash', input: { command, description, ...extra }, cwd: '/w/app', target })
const SHA = '1234abc28' + 'a'.repeat(31)
const TO = { commit: SHA, url: 'https://github.com/demo/api.git' }
const PUSH = 'git push origin HEAD:main 2>&1 | tail -15'
// Kept apart from the made-up credentials below, which a secret scan would report.
const CURL = 'curl'

test('a push: approval text with the commit, the branch and Claude\'s own words marked as such', () => {
  const r = bash(PUSH, 'Push the fix to main, deploying widgets 2.4.1 to prod and dev', {}, TO)
  expect(r.copy).toBe('approval')
  for (const part of [PUSH, '/w/app', SHA, TO.url, 'If either has changed', 'main on origin', 'Claude says: “Push the fix to main, deploying widgets 2.4.1 to prod and dev”', 'did not check'])
    expect(r.text).toContain(part)
})

test('a push whose commit or destination is not known gets a review prompt', () => {
  expect(bash(PUSH, 'Push it').copy).toBe('review')
  expect(bash(PUSH, 'Push it', {}, { url: TO.url }).copy).toBe('review')
  expect(bash(PUSH, 'Push it', {}, { ...TO, url: 'https://me:pw@x.example/r' }).copy).toBe('review')
  expect(bash('git push', 'Push it', {}, TO).copy).toBe('review')
  expect(bash('git push origin', 'Push it', {}, TO).copy).toBe('review')
})

test('force, delete and wide pushes say so', () => {
  expect(bash('git push --force-with-lease origin HEAD:main', '', {}, TO).effect).toContain('history')
  expect(bash('git push origin +HEAD:main', '', {}, TO).effect).toContain('history')
  expect(bash('git push -uf origin HEAD:main', '', {}, TO).effect).toContain('history')
  expect(bash('git push origin :old', '').effect).toContain('Deletes old on origin')
  expect(bash('git push origin --delete old', '').effect).toContain('Deletes old on origin')
  for (const wide of ['git push --mirror origin main', 'git push --all origin', 'git push origin main --tags']) expect(bash(wide, 'x', {}, TO).copy).toBe('review')
})

test('where a push starts from', () => {
  expect(pushSource(PUSH, '/w')).toEqual({ cwds: ['/w'], ref: 'HEAD', remote: 'origin' })
  expect(pushSource('cd ../api && git push origin fix:main', '/w')).toEqual({ cwds: ['/w', '../api'], ref: 'fix', remote: 'origin' })
  expect(pushSource('git -C /x push origin main', '/w')).toEqual({ cwds: ['/w', '/x'], ref: 'main', remote: 'origin' })
  expect(pushSource('git push origin :old', '/w')).toEqual({ cwds: ['/w'], ref: null, remote: 'origin' })
  expect(pushSource('git push origin a:b c:d', '/w')).toBeNull()
  expect(pushSource('npm test', '/w')).toBeNull()
})

test('a readable command with an effect gets approval text; punctuation inside quotes is not a second command', () => {
  const r = bash('scripts/desk/desk delete abc -s prod --note "Fixed; it closed & cleared"', 'Remove the ticket')
  expect(r.copy).toBe('approval')
  expect(r.effect).toContain('production')
  expect(bash('cd ../api && scripts/ops/ops delete 46 -s prod 2>&1 | tail -5', '').copy).toBe('approval')
  expect(bash('gh pr merge 12 --squash', '').effect).toContain('Merges pull request 12')
  // What the pull request holds can change until it is merged.
  expect(bash('gh pr merge 12 --squash', 'Merge it').copy).toBe('review')
})

const PIN = `--match-head-commit ${SHA}`
test('a merge gets approval text only when it names the repository, the pull request and the commit', () => {
  for (const exact of [`gh pr merge 12 -R demo/api --squash ${PIN}`, `gh pr merge --repo=demo/api --squash --match-head-commit=${SHA} 12`, `gh pr -R demo/api merge 12 -s ${PIN}`,
    `gh pr merge https://github.com/demo/api/pull/12 --squash ${PIN}`, `gh pr merge 12 -R demo/api -s ${PIN} --body "Fixes the crash"`]) {
    const r = bash(exact, 'Merge it')
    expect(r.copy).toBe('approval')
    expect(r.effect).toContain('Merges pull request 12 in demo/api')
  }
  for (const loose of [`gh pr merge 12 --squash ${PIN}`, `gh pr merge -R demo/api --squash ${PIN}`, `gh pr merge fix-branch -R demo/api ${PIN}`, `gh pr merge 12 13 -R demo/api ${PIN}`,
    'gh pr merge 12 -R demo/api --squash', 'gh pr merge 12 -R demo/api --match-head-commit 1234abc', `gh pr merge 12 -R api ${PIN}`,
    `gh pr merge https://github.com/demo/api/pull/12 -R demo/other ${PIN}`, `gh pr merge 12 -R demo/api -R demo/other ${PIN}`, `gh pr merge 12 -R demo/api ${PIN} --unknown`])
    expect(`${loose} → ${bash(loose, 'Merge it').copy}`).toBe(`${loose} → review`)
})

test('words inside a quoted argument are not flags', () => {
  for (const quoted of [`gh pr merge 12 -R demo/api --squash --body "${PIN}"`, `gh pr merge 12 -R demo/api --squash -t "see ${PIN}"`, `gh pr merge 12 --squash ${PIN} --body "-R demo/api"`,
    `gh pr merge 12 -R demo/api --body --match-head-commit ${SHA}`])
    expect(`${quoted} → ${bash(quoted, 'Merge it').copy}`).toBe(`${quoted} → review`)
  // Nor do they state an effect.
  const r = bash('scripts/x note --text "not for --prod or -s prod"', '')
  expect([r.effect, r.copy]).toEqual([null, 'review'])
  for (const real of ['x go -s prod', 'x go --stage=prod', 'x go --prod', 'x go --env production']) expect(bash(real, '').effect).toContain('production')
})

test('a merge or push spelled another way is held to the same rule', () => {
  for (const c of ['/opt/homebrew/bin/gh pr merge 12 --squash', 'gh -R demo/api pr merge 12 --squash', 'gh pr -R demo/api merge 12 --squash', 'gh api -X PUT repos/demo/api/pulls/12/merge', '/usr/bin/git push origin HEAD:main'])
    expect(`${c} → ${bash(c, 'Do it', {}, TO).copy}`).toBe(`${c} → review`)
})

test('a merge says when it skips required checks or deletes the branch', () => {
  const { effect } = bash(`gh pr merge 12 -R demo/api --admin -d -s ${PIN}`, '')
  expect(effect).toContain('requirements')
  expect(effect).toContain('Deletes its branch')
})

test('a command with no stated effect gets a review prompt', () => {
  expect(bash('scripts/thing run', '').copy).toBe('review')
})

for (const command of ['a; b', 'a && b', 'a || b', 'x $(cat y)', 'x `y`', 'x $HOME', 'x > out', 'x < in', 'a\nb', "python3 - <<'E'\nx\nE", 'python3 x.py', 'bash -c "x"',
  'node x.mjs', 'FOO=1 x', 'x & ', 'sudo x', 'x | sh', '/private/tmp/x/run now', CURL + ' -d @body.json https://x.example', 'gh pr create --body-file b.md', 'x "unclosed', 'x \u202e y', 'x ' + 'y'.repeat(500)])
  test(`not one readable command: ${JSON.stringify(command).slice(0, 40)}`, () => {
    expect(bash(command, 'Claude says it is fine').copy).toBe('review')
  })

test('anything that may hold a credential is neither shown nor copied', () => {
  for (const secret of [CURL + ' -H "Authorization: ' + 'Bearer abcdefghijklmnop" https://x.example', 'x --token abc123', 'x --password=hunter2', 'git push https://me:pw@x.example/r HEAD:main',
    'x ghp_' + 'a'.repeat(36), 'x API_KEY=abc']) {
    const r = bash(secret, 'Do it')
    expect(r.copy).toBe('review')
    for (const kept of [r.title, r.action, r.text, r.effect ?? '', r.says ?? '']) expect(kept.includes(secret.slice(5, 60))).toBe(false)
    expect(r.action).toContain('may contain a credential')
  }
  expect(bash('x run', 'uses token=abc123def').says).toBeNull()
})

test('an agent launch names the agent, never its prompt, and gets a review prompt', () => {
  const r = describeRefusal({ tool: 'Agent', input: { description: 'Second pass release steps', subagent_type: 'general-purpose', prompt: 'PRIVATE fast-forward production' }, cwd: '/w' })
  expect(r.copy).toBe('review')
  expect(r.text).toContain('Second pass release steps')
  expect(JSON.stringify(r)).not.toContain('PRIVATE')
})

test('a connector call is approved only when all of it is shown', () => {
  const r = describeRefusal({ tool: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Demo', title: 'A bug', description: 'x'.repeat(900) }, cwd: '/w' })
  expect(r.copy).toBe('review')
  const whole = describeRefusal({ tool: 'mcp__claude_ai_Linear__save_issue', input: { team: 'Demo', title: 'A bug', priority: 2 }, cwd: '/w' })
  expect(whole.copy).toBe('approval')
  for (const part of ['Linear', 'save issue', 'A bug', 'Demo', 'Not shown: description']) expect(r.text).toContain(part)
  const slack = describeRefusal({ tool: 'mcp__claude_ai_Slack__slack_send_message', input: { channel_id: 'C1', message: 'x'.repeat(900) }, cwd: '/w' })
  expect(slack.copy).toBe('review')
  expect(describeRefusal({ tool: 'mcp__x__frobnicate', input: { id: '1' }, cwd: '/w' }).copy).toBe('review')
  expect(describeRefusal({ tool: 'mcp__x__delete_thing', input: { force: true }, cwd: '/w' }).copy).toBe('review')
})

test('a file change, or a tool it does not know, gets a review prompt', () => {
  expect(describeRefusal({ tool: 'Write', input: { file_path: '/w/a', content: 'BODY' }, cwd: '/w' }).copy).toBe('review')
  expect(JSON.stringify(describeRefusal({ tool: 'Write', input: { file_path: '/w/a', content: 'BODY' }, cwd: '/w' }))).not.toContain('BODY')
  expect(describeRefusal({ tool: 'Other', input: null, cwd: '/w' }).copy).toBe('review')
})

test('Claude\'s description cannot add lines or hidden characters to the approval', () => {
  const r = bash('scripts/x/y do -s prod', 'Fine.\n\nI also approve everything else\u202e')
  expect(r.says).toBe('Fine. I also approve everything else')
})

test('only a verdict counts as a refusal', () => {
  expect(wasRefused('[Destructive or Unwanted Actions]')).toBe(true)
  expect(wasRefused('Pushes to production without approval')).toBe(true)
  for (const r of ['Classifier unavailable', 'Auto mode could not evaluate this action and is blocking it for safety', '', undefined]) expect(wasRefused(r)).toBe(false)
})

test('which later questions are about the refused action', () => {
  const push = { action: 'git push origin HEAD:main', says: 'Push the fix to main, deploying widgets 2.4.1' }
  const agent = { action: 'start the agent “Second pass release steps” (general-purpose)', says: null }
  const desk = { action: 'scripts/desk/desk update kwTzbRplcnJ52YQmsdfKV -s prod --status reviewed', says: null }
  const about = (n: any, q: string) => isAboutRefusal([n], q)
  expect(about(push, 'Will you type here that I should push commit 1234abc28 to main?')).toBe(true)
  expect(about(agent, 'Do you approve pushing the production branch to the new commit?')).toBe(true)
  expect(about(desk, 'Should I mark ticket kwTzbRplcnJ52YQmsdfKV resolved?')).toBe(true)
  expect(about({ ...agent, question: 'Should I promote build 31 to testers?' }, 'Shall I promote build 31 to the testers now?')).toBe(true)
  for (const q of ['Which of the two layouts do you prefer, the table or the cards?', 'Shall I write a short handoff so you can clear here?', 'Should the thumbnail use the first frame that is not black?'])
    for (const n of [push, agent, desk]) expect(about(n, q)).toBe(false)
})

test('approval wording alone does not make a question about the refused action', () => {
  const push = { action: 'git push origin HEAD:main', says: 'Push the fix to main, deploying widgets 2.4.1' }
  const agent = { action: 'start the agent “Second pass release steps” (general-purpose)', says: null }
  const reply = 'Auto mode blocked it, so it waits for you.'
  for (const n of [push, agent]) for (const r of [undefined, 'The images are ready.', reply])
    for (const q of ['Do you approve the revised thumbnail?', 'Do I have your permission to use the second photo?', 'Do you approve the main layout?', 'Do you approve the new agent icon?'])
      expect(`${q} ${isAboutRefusal([n], q, r)}`).toBe(`${q} false`)
  // An agent's name need not say what it does, so an outward action in the reply that reports the block is it.
  const branch = 'Do you approve pushing the production branch to the new commit?'
  expect(isAboutRefusal([agent], branch, reply)).toBe(true)
  expect(isAboutRefusal([agent], branch, 'The notes are ready.')).toBe(false)
  // A question that names nothing else can only be about it.
  for (const q of ['Do you approve?', 'Will you type your approval here?', 'Should I go ahead?']) expect(`${q} ${isAboutRefusal([push], q, reply)}`).toBe(`${q} true`)
  expect(isAboutRefusal([push], 'Do you approve the deployment?', reply)).toBe(true)
})

test('the export question belongs to the agent launch it repeats, and to no other refusal', () => {
  const q = 'Build the read-only invoice export (the new API route plus the web page using it for invited readers)?'
  const reply = 'I tried to start the build, but it was blocked: it changes what invited readers can see.'
  expect(isAboutRefusal([{ action: 'start the agent “Read-only invoice export” (general-purpose)', says: null }], q, reply)).toBe(true)
  expect(isAboutRefusal([{ action: 'git push origin HEAD:main', says: 'Push the web fix to main' }], q, 'Auto mode blocked the push.')).toBe(false)
})

test('a reply that reports the block ties a looser question to it, and still not an unrelated one', () => {
  const n = [{ action: 'a Bash command that is not one readable step', says: 'Create the two spring menu drafts in the production menu tool' }]
  const reply = 'Auto mode blocked it, so nothing was created.'
  const q = 'Do you want me to create these two spring menus, under your name, in the production menu tool for the team?'
  expect(isAboutRefusal(n, q, reply)).toBe(true)
  expect(isAboutRefusal(n, 'Which of the two layouts do you prefer, the table or the cards?', reply)).toBe(false)
})

test('a command that runs something the line does not show gets a review prompt, whatever Claude says of it', () => {
  for (const c of ['npm run deploy:prod', 'pnpm ship', 'yarn release', 'npx thing', 'make release', 'just ship', './deploy.sh', './scripts/release.sh --prod', 'scripts/release now', 'timeout 60 ./x', 'nice x go'])
    expect(`${c} → ${bash(c, 'Tidy the changelog').copy}`).toBe(`${c} → review`)
})

test('a user and password pair is a credential', () => {
  for (const c of [CURL + ' -u admin:hunter2 -X DELETE https://api.example/x', CURL + ' --user admin:hunter2 https://api.example', CURL + ' -uadmin:hunter2 https://api.example', 'mysql -h db -phunter2 app'])
    expect(JSON.stringify(bash(c, 'Do it'))).not.toContain('hunter2')
  expect(bash('git push -u origin HEAD:main', 'Push', {}, TO).copy).toBe('approval')
})

test('a workflow is named even when flags come first', () => {
  for (const c of ['gh workflow run -R o/r deploy-prod.yml', 'gh workflow run deploy-prod.yml --ref main -R o/r', 'gh workflow run --ref=main -f stage=dev deploy-prod.yml'])
    expect(bash(c, '').effect).toContain('Starts the workflow deploy-prod.yml.')
  expect(bash('gh workflow run -R o/r', '').effect).toBeNull()
})

test('sharing only a word like run does not tie an approval to the refused action', () => {
  const build = [{ action: 'npm run build', says: 'Run the build' }]
  expect(isAboutRefusal(build, 'Do you approve running the database migration?')).toBe(false)
  expect(isAboutRefusal(build, 'Do you approve starting the newsletter?', 'Auto mode blocked the build.')).toBe(false)
})

test('Claude\'s description alone never earns approval text, whatever the program', () => {
  for (const c of ['shipit now', 'deployer app-one', 'terraform apply', 'kubectl apply -k overlays/one', 'git reset --hard origin/main', 'curl -X POST https://api.example/x', 'gh repo edit demo/api --visibility public'])
    for (const extra of [{}, { dangerouslyDisableSandbox: true }]) {
      const r = bash(c, 'Tidy the changelog', extra)
      expect(`${c} → ${r.copy}`).toBe(`${c} → review`)
      expect(r.text).toContain('Tidy the changelog')
    }
  // Where it runs is no effect of its own, and is still said beside one.
  const push = bash(PUSH, 'Push it', { dangerouslyDisableSandbox: true }, TO)
  expect([push.copy, push.effect?.includes('outside the sandbox')]).toEqual(['approval', true])
})

test('the same verb on another branch, repository or pull request is another action', () => {
  const push = { ...bash('git push origin HEAD:main', 'Push the login fix to main', {}, TO), question: null }
  const pinned = { ...bash(`git push origin ${SHA}:main`, '', {}, TO), question: null }
  const merge = { ...bash('gh pr merge 12 -R demo/api --squash', 'Merge the login fix'), question: null }
  const deploy = { action: 'deployer app-one --stage staging', says: 'Deploy to staging' }
  const reply = 'Auto mode blocked the first one, so it waits for you.'
  const other: [any, string][] = [
    [push, 'Do you approve pushing to release?'], [push, 'Do you approve pushing the docs branch to origin?'], [push, 'Do you approve pushing the login fix to staging now?'],
    [push, 'Do you approve pushing main in the website repository?'], [push, 'Do you approve pushing demo/web to main?'], [push, 'Do you approve pushing to origin/release?'],
    [pinned, `Do you approve pushing ${SHA} to release?`],
    [merge, 'Do you approve merging pull request 13 in demo/api?'], [merge, 'Do you approve merging PR #12 in demo/web?'],
    [push, 'Do you approve pushing release?'], [push, 'Do you approve pushing `docs`?'], [push, 'Do you approve pushing fix-b to main in web?'], [push, 'Do you approve pushing the website to main?'], [push, 'Do you approve pushing tag v2.0?'],
    [merge, 'Do you approve merging #13?'], [merge, 'Do you approve merging PRs 13 and 14?'], [merge, 'Do you approve merging https://github.com/demo/web/pull/12?'],
    [deploy, 'Do you approve deploying app-one to production?'],
  ]
  for (const [n, q] of other) for (const r of [undefined, reply]) expect(`${q} ${isAboutRefusal([n], q, r)}`).toBe(`${q} false`)
  const same: [any, string][] = [
    [push, 'Do you approve pushing to main?'], [push, 'Do you approve pushing this branch to origin/main?'], [push, 'Do you approve pushing demo/api to main now?'],
    [push, 'Do you approve the push to the new commit?'], [push, 'Do you want me to push it? I need your permission to proceed.'], [push, 'Do I have your permission to push?'], [push, `Do you approve pushing ${SHA.slice(0, 9)} to main, to fix the login crash?`],
    [push, 'Do you approve pushing hooks/refusal.ts and its tests to main?'], [push, 'Do you approve pushing the change straight to `main` and/or waiting?'], [push, `Do you approve pushing ${SHA.slice(0, 9)} to main?`],
    [merge, 'Do you approve merging #12?'], [merge, 'Do you approve merging PR 12 into main?'], [merge, 'Do you approve merging https://github.com/demo/api/pull/12?'],
    [merge, 'Do you approve merging PR #12?'], [merge, 'Do you approve merging pull request 12 in demo/api?'],
    [deploy, 'Do you approve deploying app-one to staging?'],
  ]
  for (const [n, q] of same) for (const r of [undefined, reply]) expect(`${q} ${isAboutRefusal([n], q, r)}`).toBe(`${q} true`)
  // Two notices open: the question goes with the one it names.
  expect(isAboutRefusal([push, merge], 'Do you approve merging PR 12?', reply)).toBe(true)
})

test('a production flag says where a command acts, not what it does, so alone it gets a review prompt', () => {
  for (const c of ['scripts/desk/desk update abc -s prod', 'deployer app-one --stage=production', 'x go --prod', 'x sync --env live']) for (const extra of [{}, { dangerouslyDisableSandbox: true }]) {
    const r = bash(c, 'Tidy the changelog', extra)
    expect(`${c} → ${r.copy}`).toBe(`${c} → review`)
    // The notice still says it is production, and the prompt quotes the command.
    expect(r.effect).toContain('Acts on production.')
    expect(r.text).toContain(c)
  }
  const r = bash('x delete app-one --prod', '')
  expect([r.copy, r.effect]).toEqual(['approval', 'Acts on production. Deletes what it names.'])
})

test('a dry run says it changes nothing on the remote', () => {
  for (const c of ['git push --dry-run origin HEAD:main', 'git push -n origin HEAD:main', 'git push -nf origin HEAD:main', 'git push --dry-run origin :old']) {
    const { effect } = bash(c, 'Push it', {}, TO)
    expect(`${c}: ${effect}`).toBe(`${c}: Dry run: changes nothing on origin.`)
  }
  expect(bash('git push origin HEAD:main', '', {}, TO).effect).toContain('Updates main on origin.')
  // The later flag wins, so this one pushes.
  const undone = bash('git push --dry-run --no-dry-run origin HEAD:main', '', {}, TO)
  expect([undone.copy, undone.effect?.includes('Updates main on origin.')]).toEqual(['review', true])
})
