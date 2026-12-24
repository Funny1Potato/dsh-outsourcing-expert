/** Keyless integration check against an installed DSH runtime, with an isolated home. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const presetIds = ['outsourcing-expert', 'outsourcing-expert-reverse', 'leader']
const models = ['test-model', 'other-model']
const table = '| provider/model | 能力档位 | 擅长什么 | 不适合什么 | 来源 |\n'
  + '| --- | --- | --- | --- | --- |\n'
  + '| fixture/test-model | 代码专精 | 写代码 | 多模态 | 测试夹具 |\n'
  + '| fixture/other-model | 轻量快速 | 总结 | 复杂推理 | 测试夹具 |'

const scout = {
  name: 'scout', description: 'fixture/other-model：调研模型', prompt: 'Return the fixture capability table.',
  provider: 'fixture', model: 'other-model',
}
const parentCalls = [
  ['early', 'subagent', scout],
  ['providers', 'list_subagent_models', {}],
  ['models', 'list_subagent_models', { provider: 'fixture' }],
  ['start', 'subagent', scout],
  ['pending', 'subagent_fork', { description: 'Wait for scouting', prompt: 'Still busy?' }],
  ['agents', 'list_agents', {}],
  ['wait', 'wait_agent', { timeout_ms: 10000 }],
]
const childCalls = [['search', 'web_search', { queries: ['fixture model capabilities'] }]]
const workflowCall = ['workflow-check', 'workflow', {
  meta: { name: 'compat-check', description: 'Verify the legacy workflow tool' },
  script: 'return 212 + 19',
}]

function textOf(message) {
  return message.content.map(block => block.text).join('\n')
}

function checkResult(messages, id, expected, isError = false) {
  const result = messages.find(message => message.role === 'tool' && message.toolCallId === id)
  assert.ok(result, `Missing tool result: ${id}`)
  assert.equal(result.isError, isError, `${id}: ${textOf(result)}`)
  assert.match(textOf(result), expected, id)
}

// Drive both real agent loops with deterministic calls, including the two denied delegations.
function fixtureAdapter(LlmAdapter, store, expectWorkflow) {
  const callsForParent = expectWorkflow ? [...parentCalls, workflowCall] : parentCalls
  class FixtureAdapter extends LlmAdapter {
    release = Promise.withResolvers()

    async listModels(provider) { return models.map(id => ({ provider, id, name: id })) }
    async *stream({ model, messages, tools }) {
      const child = model === 'other-model'
      const calls = child ? childCalls : callsForParent
      const step = messages.filter(message => message.role === 'tool').length
      const call = calls[step]
      if (child) this.childMessages = messages
      if (call) {
        const [id, name, args] = call
        assert.ok(tools.some(tool => tool.name === name), `${name} unavailable`)
        if (id === 'wait') {
          this.cachedBeforeWait = fs.existsSync(store)
          this.release.resolve()
        }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) }
      } else {
        // Keep the scout running until the parent has observed its receipt and tried a second call.
        if (child) await this.release.promise
        yield { type: 'text-delta', index: 0, text: child ? table : 'Done' }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return new FixtureAdapter()
}

async function verifyPreset(ctx, id, scratch, { LlmAdapter, createUserMessage }, expectWorkflow) {
  assert.equal((await ctx.agentPresets.resolve(id)).broken, undefined, `${id} failed to mount`)
  const store = path.join(scratch, id, 'models.json')
  const adapter = fixtureAdapter(LlmAdapter, store, expectWorkflow)
  const unregister = ctx.llm.registerAdapter(['fixture'], adapter)
  let handle, timeout
  try {
    handle = await ctx.agents.create({
      sessionId: `verify-${id}`,
      meta: { cwd: path.join(scratch, 'work') },
      agentOptions: { provider: 'fixture', model: 'test-model' },
      setup: async child => { await ctx.agentPresets.mount(child, id) },
    })
    const agent = handle.agent
    const assemble = () => ctx.systemPrompt.assemble({ agent, scope: agent, session: agent.session })
    const discipline = assembly => assembly.sections.find(section => section.name === 'outsourcing-expert:discipline')?.text
    const initial = await assemble()
    const { tools } = initial
    assert.equal(tools.filter(tool => tool.name === 'workflow').length, expectWorkflow ? 1 : 0,
      `${id}: workflow availability does not match the installed host`)
    assert.ok(!tools.some(tool => tool.name === 'ralph'), `${id}: Ralph must remain disabled`)
    for (const name of ['subagent', 'subagent_fork', 'list_subagent_models', 'list_agents', 'wait_agent']) {
      assert.equal(tools.filter(tool => tool.name === name).length, 1, `${id}: ${name} missing or duplicated`)
    }
    const params = tools.find(tool => tool.name === 'subagent').parameters.properties
    for (const key of ['provider', 'model', 'reasoning_effort']) assert.ok(params[key], `${id}: ${key} missing`)
    assert.equal(params.run_in_background, undefined, 'This check expects the asynchronous delegation API')
    const prompt = discipline(initial)
    assert.doesNotMatch(prompt, /run_in_background/)
    assert.match(prompt, /完成通知/)
    assert.match(prompt, /wait_agent/)

    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run fixture' }] }))
    await Promise.race([
      agent.whenIdle(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${id}: agent did not finish`)), 15000)
      }),
    ])
    const messages = agent.session.deriveMessages()
    checkResult(messages, 'early', /list_subagent_models/, true)
    checkResult(messages, 'providers', /fixture/)
    checkResult(messages, 'models', /fixture\/test-model[\s\S]*fixture\/other-model/)
    checkResult(messages, 'start', /started subagent/)
    checkResult(messages, 'pending', /尚未完成.*wait_agent/, true)
    checkResult(messages, 'agents', /scout/)
    checkResult(messages, 'wait', /"timedOut":\s*false/)
    if (expectWorkflow) {
      // The leader runs the script. Both outsourcing presets must deny the same call.
      checkResult(messages, 'workflow-check', id === 'leader' ? /\b231\b/ : /外包高手/, id !== 'leader')
    }
    assert.equal(adapter.cachedBeforeWait, false, 'Activation receipt must not be cached')
    assert.ok(adapter.childMessages, `${id}: selected child model was never called`)
    checkResult(adapter.childMessages, 'search', /fixture-search-result/)
    assert.ok(messages.some(message => message.role === 'user' && textOf(message).includes('测试夹具')),
      `${id}: parent did not receive the scout's answer`)
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).models.length, 2)
    const cached = discipline(await assemble())
    assert.match(cached, /fixture\/other-model/)
    assert.doesNotMatch(cached, /run_in_background/)
    const workflow = expectWorkflow ? (id === 'leader' ? 'executed' : 'denied') : 'absent'
    console.log(`PASS ${id}: mounted, roster enforced, model selected, search, wait, completion and cache verified, workflow ${workflow}`)
  } finally {
    clearTimeout(timeout)
    adapter.release.resolve()
    await handle?.dispose()
    unregister()
  }
}

async function verify(runtime) {
  const scratchRoot = path.resolve(os.tmpdir())
  const scratch = fs.mkdtempSync(path.join(scratchRoot, 'dsh-preset-verify-'))
  // Keep the test profile, sessions and host scratch files out of the user's DSH home.
  process.env.DSH_HOME = path.join(scratch, 'home')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const installAnchor = path.join(runtime, 'package.json')
  const req = createRequire(installAnchor)
  const host = name => import(pathToFileURL(req.resolve(name)).href)
  let ctx
  try {
    // DSH's Windows workflow sandbox requires a temp directory outside the workspace.
    fs.mkdirSync(path.join(scratch, 'work'))
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = fs.mkdtempSync(path.join(scratch, 'tmp-'))
    const { boot, loadOverlayPatches, createRuntimeResolution, PluginPackages } = await host('@deepseek-ai/dsh-app-boot')
    const resolution = await createRuntimeResolution({ installAnchor, home: process.env.DSH_HOME })
    const prepare = async root => { await root.plugin(PluginPackages, { resolution }) }
    const expectWorkflow = ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow']
      .every(name => resolution.entries.some(entry => entry.name === name))
    const llm = await host('@deepseek-ai/dsh-llm')
    // Let each host parse its own !!js tags. DSH 0.3's Cordis no longer exports entryListSchema.
    const readPatches = dir => loadOverlayPatches('preset-verify', path.join(dir, 'cordis.patch.yml'))
    const baseDir = path.dirname(req.resolve('@deepseek-ai/dsh-base/package.json'))
    const base = readPatches(baseDir)
    const pluginDir = path.resolve(__dirname, '..')
    const patches = readPatches(pluginDir)
    // Let the host resolve its own packages after evaluating disabled groups.
    // Only the plugin under test comes from this checkout.
    const localize = (value, presetId) => {
      if (!value || typeof value !== 'object') return
      if (value.name === '@deepseek-ai/dsh-agent-preset') presetId = value.config.id
      if (value.name === 'dsh-outsourcing-expert') {
        value.name = pathToFileURL(path.join(pluginDir, 'src/index.js')).href
        assert.ok(presetIds.includes(presetId))
        value.config.storeDir = path.join(scratch, presetId)
      }
      for (const child of Object.values(value)) localize(child, presetId)
    }
    localize(patches)
    const profile = path.join(resolution.profilesDir, 'verify')
    fs.mkdirSync(profile, { recursive: true })
    const config = path.join(profile, 'cordis.yml')
    fs.writeFileSync(config, '[]\n')
    const hostTools = ['tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'tool-web']
    if (expectWorkflow) hostTools.push('workflow-ptc', 'tool-workflow')
    const layers = [
      ...base,
      // Require the preset to supply its own tools, as in the Web and Desktop profiles.
      ...hostTools.map(id => ({ id, disabled: true })),
      { id: 'session-title-llm', disabled: true },
      { id: 'web', config: { searchProvider: 'fixture', fetchProvider: 'http' } },
      { insert: [
        { id: 'verify-presets', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: presetIds[0] } },
        {
          id: 'verify-models', name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings',
          config: { enabled: true, allowedModels: models.map(model => ({ provider: 'fixture', model })) },
        },
      ] },
      ...patches,
    ]
    ctx = await boot('preset-verify', config, layers, prepare, pathToFileURL(runtime + path.sep).href)
    ctx.web.registerSearchProvider({
      id: 'fixture', available: () => true,
      async search() { return { content: 'fixture-search-result', sources: [], truncated: false } },
    })
    for (const id of presetIds) await verifyPreset(ctx, id, scratch, llm, expectWorkflow)
    console.log(`PASS DSH ${JSON.parse(fs.readFileSync(req.resolve('@deepseek-ai/dsh-tool-subagent/package.json'), 'utf8')).version}: all three presets`)
  } finally {
    try { await ctx?.fiber.dispose() } finally {
      assert.equal(path.dirname(path.resolve(scratch)), scratchRoot)
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }
}

if (process.argv[2] === '--runtime') {
  verify(path.resolve(process.argv[3])).catch(error => { console.error(error); process.exitCode = 1 })
} else {
  const command = process.argv[2] ?? process.env.PATH.split(path.delimiter)
    .map(dir => path.join(dir, 'dsh.cmd')).find(file => fs.existsSync(file))
  if (!command) throw new Error('Pass the DeepSeek Harness executable, or use --runtime <unpacked dsh directory>')
  const executable = command.endsWith('.cmd') ? path.resolve(path.dirname(command), '../../../../DeepSeek Harness.exe') : path.resolve(command)
  const runtime = path.join(path.dirname(executable), 'resources/app.asar/dsh')
  const result = spawnSync(executable, ['--expose-internals', __filename, '--runtime', runtime], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true, timeout: 45000,
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
