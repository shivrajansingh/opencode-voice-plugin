import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OrchestratorController,
  buildOrchestratorPrompt,
  parseOrchestratorReply,
} from '../dist/orchestrator.js';
import { resolveOptions } from '../dist/options.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

class FakeEnv {
  constructor() {
    this.sessions = new Map();
    this.counter = 0;
    this.orchestratorReplies = [];
    this.controller = undefined;
  }

  context() {
    return {
      agent: {
        list: async () => ({ data: [{ id: 'voice-orchestrator' }] }),
      },
      session: {
        create: async (input) => {
          const id = `ses_${++this.counter}`;
          const session = {
            id,
            title: input.title ?? '',
            agent: input.agent ?? 'build',
            model: input.model,
            location: input.location ?? { directory: '/project' },
            messages: [],
            prompts: [],
            interrupted: 0,
            removed: false,
          };
          this.sessions.set(id, session);
          return { id, model: session.model, location: session.location };
        },
        get: async ({ sessionID }) => {
          const session = this.sessions.get(sessionID);
          if (!session) throw new Error('not found');
          return {
            id: session.id,
            model: session.model,
            location: session.location,
            outcome: 'succeeded',
          };
        },
        prompt: async (input) => {
          const session = this.sessions.get(input.sessionID);
          if (!session) throw new Error('not found');
          session.prompts.push({ ...input });
          if (session.agent === 'voice-orchestrator') {
            const reply = this.orchestratorReplies.shift();
            if (reply !== undefined) {
              queueMicrotask(() => {
                session.messages.push({
                  id: `msg_${session.messages.length + 1}`,
                  type: 'assistant',
                  content: [{ type: 'text', text: reply }],
                });
                void this.controller.handleSessionFinished(session.id);
              });
            }
          }
          return { id: `inbox_${session.prompts.length}` };
        },
        context: async ({ sessionID }) => {
          const session = this.sessions.get(sessionID);
          return session ? session.messages : [];
        },
        interrupt: async ({ sessionID }) => {
          const session = this.sessions.get(sessionID);
          if (session) session.interrupted += 1;
        },
        remove: async ({ sessionID }) => {
          const session = this.sessions.get(sessionID);
          if (session) session.removed = true;
        },
      },
    };
  }

  finishSession(sessionID, text) {
    const session = this.sessions.get(sessionID);
    session.messages.push({
      id: `msg_${session.messages.length + 1}`,
      type: 'assistant',
      content: [{ type: 'text', text }],
    });
    return this.controller.handleSessionFinished(sessionID);
  }

  failSession(sessionID, message) {
    return this.controller.handleSessionFailed(sessionID, message);
  }
}

function setup(options = {}) {
  const env = new FakeEnv();
  const spoken = [];
  const stops = [];
  const logs = [];
  const controller = new OrchestratorController(
    resolveOptions({
      orchestrator: true,
      orchestratorAgent: 'voice-orchestrator',
      orchestratorTimeoutMs: 5000,
      ...options,
    }),
    {
      pushSpeech: (text, tag) => spoken.push({ text, tag }),
      stopSpeech: () => stops.push(Date.now()),
      debug: (text) => logs.push(text),
    },
  );
  env.controller = controller;
  const ctx = env.context();
  ctx.session.create = (input) => {
    if (input.agent === 'voice-orchestrator') {
      return env.context().session.create(input);
    }
    return env.context().session.create(input);
  };
  return { env, controller, ctx, spoken, stops, logs };
}

async function attach(env, controller, ctx) {
  env.sessions.set('ses_user', {
    id: 'ses_user',
    title: 'User session',
    agent: 'build',
    model: { providerID: 'provider', id: 'model' },
    location: { directory: '/project' },
    messages: [],
    prompts: [],
    interrupted: 0,
    removed: false,
  });
  await controller.attach(ctx);
}

test('parses orchestrator JSON actions and falls back for plain text', () => {
  const reply = parseOrchestratorReply(
    JSON.stringify({
      reply: 'Working on it.',
      actions: [
        { type: 'spawn', agent: 'plan', title: 'Plan it', prompt: 'Plan the feature' },
        { type: 'cancel', task_id: 'task_1' },
        { type: 'revoke', task_id: 'task_2' },
        { type: 'edit', task_id: 'task_3', instruction: 'Focus on tests' },
        { type: 'edit', task_id: 'task_4', title: 'New title', prompt: 'Use TypeScript' },
        { type: 'answer', task_id: 'task_5', answer: 'Use port 3000' },
        { type: 'answer', task_id: 'task_6', answer: '' },
      ],
    }),
  );
  assert.equal(reply.reply, 'Working on it.');
  assert.deepEqual(
    reply.actions.map((action) => action.type),
    ['spawn', 'cancel', 'cancel', 'edit', 'edit', 'answer'],
  );
  assert.equal(reply.actions[0].agent, 'plan');
  assert.equal(reply.actions[3].instruction, 'Focus on tests');
  assert.equal(reply.actions[4].title, 'New title');
  assert.equal(reply.actions[5].answer, 'Use port 3000');

  const plain = parseOrchestratorReply('Hello there, I can answer that directly.');
  assert.equal(plain.reply, 'Hello there, I can answer that directly.');
  assert.deepEqual(plain.actions, []);
  assert.throws(() => parseOrchestratorReply('{"actions":[]}'));
});

test('builds a prompt with the background task board and recent history', () => {
  const prompt = buildOrchestratorPrompt({
    userText: 'What is running?',
    history: [
      { role: 'user', text: 'Start the build' },
      { role: 'assistant', text: 'Starting it now.' },
    ],
    tasks: [
      {
        id: 'task_abc',
        title: 'Fix tests',
        prompt: 'Fix the failing tests',
        agent: 'build',
        sessionID: 'ses_2',
        status: 'running',
        createdAt: 1,
        updatedAt: 2,
        directory: '/project',
      },
    ],
  });
  assert.match(prompt, /BACKGROUND TASKS:/);
  assert.match(prompt, /"id": "task_abc"/);
  assert.match(prompt, /"title": "Fix tests"/);
  assert.match(prompt, /"status": "running"/);
  assert.match(prompt, /User: Start the build/);
  assert.match(prompt, /Assistant: Starting it now\./);
  assert.match(prompt, /USER: What is running\?$/);
});

test('asks the orchestrator, spawns a task, and announces its completion', async () => {
  const { env, controller, ctx, spoken, stops } = setup();
  await attach(env, controller, ctx);

  assert.equal(await controller.available(), true);
  assert.equal(controller.busy, false);

  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'I will inspect the project.',
      actions: [
        {
          type: 'spawn',
          agent: 'build',
          title: 'Inspect project',
          prompt: 'Look at the files and report.',
        },
      ],
    }),
  );

  const result = await controller.ask(ctx, 'ses_user', 'Please inspect the project');
  assert.deepEqual(result, { ok: true });
  assert.equal(controller.busy, true);
  assert.equal(stops.length, 1);

  await waitFor(() => spoken.some((item) => item.text === 'I will inspect the project.'), 'orchestrator reply');
  await waitFor(() => controller.listTasks().length === 1, 'spawned task');

  const orchestratorSession = [...env.sessions.values()].find((session) => session.title === 'Voice orchestrator');
  assert.ok(orchestratorSession);
  assert.equal(orchestratorSession.agent, 'voice-orchestrator');
  assert.match(orchestratorSession.prompts[0].text, /BACKGROUND TASKS:/);
  assert.match(orchestratorSession.prompts[0].text, /USER: Please inspect the project/);
  assert.equal(orchestratorSession.removed, true);

  const task = controller.listTasks()[0];
  assert.equal(task.status, 'running');
  assert.equal(task.title, 'Inspect project');
  assert.equal(task.agent, 'build');
  const taskSession = env.sessions.get(task.sessionID);
  assert.equal(taskSession.agent, 'build');
  assert.equal(taskSession.title, '[Voice task] Inspect project');
  assert.match(taskSession.prompts[0].text, /background subagent/);
  assert.match(taskSession.prompts[0].text, /Task: Look at the files and report\./);
  assert.equal(controller.busy, false);

  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'The project inspection is complete and everything looks fine.',
      actions: [],
    }),
  );
  await env.finishSession(task.sessionID, 'All files checked.');

  await waitFor(
    () => spoken.some((item) => item.text === 'The project inspection is complete and everything looks fine.'),
    'task summary speech',
  );
  assert.equal(task.status, 'completed');
  assert.equal(task.result, 'All files checked.');
  assert.equal(
    spoken.some((item) => item.text === 'All files checked.'),
    false,
    'raw task output must not be spoken directly',
  );

  const summarySession = [...env.sessions.values()].find(
    (session) => session.title === 'Voice task summary',
  );
  assert.ok(summarySession);
  assert.match(summarySession.prompts[0].text, /TASK COMPLETED/);
  assert.match(summarySession.prompts[0].text, /Title: Inspect project/);
  assert.match(summarySession.prompts[0].text, /All files checked\./);
  assert.match(summarySession.prompts[0].text, /"status": "completed"/);
  assert.equal(summarySession.removed, true);
  await waitFor(() => !controller.busy, 'summary turn to finish');
});

test('edits, answers, revokes, and interrupts subagents', async () => {
  const { env, controller, ctx, spoken, stops } = setup();
  await attach(env, controller, ctx);

  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'Starting the task.',
      actions: [{ type: 'spawn', agent: 'plan', title: 'Check tests', prompt: 'Review the test suite.' }],
    }),
  );
  await controller.ask(ctx, 'ses_user', 'Review the test suite');
  await waitFor(() => controller.listTasks().length === 1, 'task spawn');
  const task = controller.listTasks()[0];
  const taskSession = env.sessions.get(task.sessionID);
  await waitFor(() => spoken.some((item) => item.text === 'Starting the task.'), 'first reply');

  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'I told the task to focus on failing tests, and answered its question.',
      actions: [
        { type: 'edit', task_id: task.id, title: 'Check failing tests', instruction: 'Focus on failing tests.' },
        { type: 'answer', task_id: task.id, answer: 'Use the staging server.' },
      ],
    }),
  );
  const second = await controller.ask(ctx, 'ses_user', 'Focus on failing tests and use staging');
  assert.deepEqual(second, { ok: true });
  await waitFor(
    () => taskSession.prompts.some((prompt) => prompt.text === 'Update from the orchestrator: Focus on failing tests.'),
    'edit prompt',
  );
  await waitFor(
    () => taskSession.prompts.some((prompt) => prompt.text.includes('Answer from the user via the orchestrator: Use the staging server.')),
    'answer prompt',
  );
  const editPrompt = taskSession.prompts.find((prompt) => prompt.text.startsWith('Update from the orchestrator:'));
  const answerPrompt = taskSession.prompts.find((prompt) => prompt.text.startsWith('Answer from the user via the orchestrator:'));
  assert.equal(editPrompt.delivery, 'steer');
  assert.equal(answerPrompt.delivery, 'steer');
  assert.equal(task.title, 'Check failing tests');
  assert.equal(task.status, 'running');
  await waitFor(() => !controller.busy, 'second turn done');

  const spokenBeforeCancel = spoken.length;
  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'I revoked that task.',
      actions: [{ type: 'cancel', task_id: task.id }],
    }),
  );
  await controller.ask(ctx, 'ses_user', 'Cancel that task');
  await waitFor(() => task.status === 'cancelled', 'task cancellation');
  await waitFor(() => spoken.some((item) => item.text === 'I revoked that task.'), 'cancel reply');
  assert.equal(taskSession.interrupted, 1);

  await env.finishSession(task.sessionID, 'Late result that must be ignored.');
  await delay(80);
  assert.equal(task.status, 'cancelled');
  assert.equal(
    spoken.slice(spokenBeforeCancel).some((item) => item.text.includes('Late result')),
    false,
  );
  assert.equal(
    spoken.slice(spokenBeforeCancel).some((item) => item.tag === 'task-summary'),
    false,
  );
  await waitFor(() => !controller.busy, 'cancel turn done');
});

test('a new user question interrupts a pending orchestrator turn and stops speech', async () => {
  const { env, controller, ctx, spoken, stops } = setup();
  await attach(env, controller, ctx);

  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'First answer.',
      actions: [{ type: 'spawn', agent: 'build', title: 'First task', prompt: 'Do the first thing.' }],
    }),
  );
  await controller.ask(ctx, 'ses_user', 'First question');
  await waitFor(() => spoken.some((item) => item.text === 'First answer.'), 'first answer');
  const firstEphemeral = [...env.sessions.values()].find((session) => session.title === 'Voice orchestrator');
  assert.equal(firstEphemeral.removed, true);

  env.orchestratorReplies.length = 0;
  await controller.ask(ctx, 'ses_user', 'Second question that stays pending');
  await waitFor(() => controller.busy, 'second turn active');
  const pendingSessions = [...env.sessions.values()].filter(
    (session) => session.title === 'Voice orchestrator' && !session.removed,
  );
  assert.equal(pendingSessions.length, 1);
  const pendingID = pendingSessions[0].id;

  env.orchestratorReplies.push(JSON.stringify({ reply: 'Replacement answer.', actions: [] }));
  const stopsBefore = stops.length;
  await controller.ask(ctx, 'ses_user', 'Third question');
  assert.ok(stops.length >= stopsBefore + 1);
  await waitFor(() => spoken.some((item) => item.text === 'Replacement answer.'), 'replacement answer');
  assert.equal(env.sessions.get(pendingID).removed, true);
  assert.ok(env.sessions.get(pendingID).interrupted >= 1);
  assert.equal(
    spoken.some((item) => item.text === 'Second question that stays pending'),
    false,
  );
  await waitFor(() => !controller.busy, 'replacement turn done');
});

test('reports failed tasks and missing agents', async () => {
  const { env, controller, ctx, spoken } = setup();
  await attach(env, controller, ctx);

  env.orchestratorReplies.push(
    JSON.stringify({
      reply: 'Trying that task.',
      actions: [{ type: 'spawn', agent: 'build', title: 'Broken task', prompt: 'Break something.' }],
    }),
  );
  await controller.ask(ctx, 'ses_user', 'Run broken task');
  await waitFor(() => controller.listTasks().length === 1, 'task');
  const task = controller.listTasks()[0];
  await waitFor(() => spoken.some((item) => item.text === 'Trying that task.'), 'reply');

  env.orchestratorReplies.push(
    JSON.stringify({ reply: 'The broken task failed.', actions: [] }),
  );
  await env.failSession(task.sessionID, 'Command failed with exit code 1.');
  await waitFor(() => task.status === 'failed', 'task failure');
  assert.equal(task.error, 'Command failed with exit code 1.');
  await waitFor(() => spoken.some((item) => item.text === 'The broken task failed.'), 'failure summary');
  const summarySession = [...env.sessions.values()].find((session) => session.title === 'Voice task summary');
  assert.match(summarySession.prompts[0].text, /TASK FAILED/);
  assert.match(summarySession.prompts[0].text, /Command failed with exit code 1\./);

  const missing = setup({ orchestratorAgent: 'does-not-exist' });
  await attach(missing.env, missing.controller, missing.ctx);
  assert.equal(await missing.controller.available(), false);
  const rejected = await missing.controller.ask(missing.ctx, 'ses_user', 'Hello');
  assert.equal(rejected.ok, false);
  assert.match(rejected.error ?? '', /not configured/);
});
