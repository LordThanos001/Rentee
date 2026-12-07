import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import {
  buildTurnIndex,
  isRailTurn,
  selectedTurnIndex,
  visibleRailTurnIndex,
} from './turn-index.ts';
import { RAIL_MAX_TURNS, railWindowOffset } from './rail-scrub.ts';
import {
  ContentType,
  type AgentContent,
  type TextContent,
  type ComponentContent,
} from '../../../../vendor/agent-library/types/content.ts';

let messageIdCounter = 0;

function surface(responseId: string, surfaceId: string, title: string): ComponentContent {
  return {
    messageId: `m${messageIdCounter++}`,
    responseId,
    type: ContentType.Component,
    componentName: 'Surface',
    props: { surfaceId },
    fallbackText: title,
    streaming: {
      toolName: 'RenderGuide',
      toolCallId: `call-${messageIdCounter}`,
      state: 'output-available',
    },
  };
}

test('retains every turn-to-artifact association and its own preview across later updates', () => {
  const messages: AgentContent[] = [
    userText('Treatment', { responseId: 'r1' }),
    surface('r1', 'a', 'Overview'),
    userText('Pain?', { responseId: 'r2' }),
    surface('r2', 'a', 'Comfort'),
    userText('Recovery?', { responseId: 'r3' }),
    surface('r3', 'a', 'Recovery'),
    userText('Compare', { responseId: 'r4' }),
    surface('r4', 'b', 'Comparison'),
  ];
  for (const source of [messages, structuredClone(messages)]) {
    const turns = buildTurnIndex(source);
    assert.deepEqual(
      turns.map((turn) => turn.surfaceIds),
      [['a'], ['a'], ['a'], ['b']],
    );
    assert.deepEqual(
      turns.map((turn) => turn.responsePreview),
      ['Overview', 'Comfort', 'Recovery', 'Comparison'],
    );
    assert.ok(turns.every((turn) => turn.responseText === ''));
  }
});

test('final screen wins over intermediate source text in live and restored history', () => {
  const messages = [
    userText('Расскажи про материалы', { responseId: 'r1' }),
    assistantText('## https://example.com/materials/\nSearch result', { responseId: 'r1' }),
    surface(
      'r1',
      'materials',
      '# Материалы\n\n**Хлопок** и _латекс_. [Подробнее](https://example.com/materials/)',
    ),
  ];
  for (const input of [messages, structuredClone(messages)]) {
    const [turn] = buildTurnIndex(input);
    assert.equal(turn.request, 'Расскажи про материалы');
    assert.equal(turn.responsePreview, 'Материалы Хлопок и латекс. Подробнее');
    assert.match(turn.responseText, /Search result/);
  }
});

test('history cleanup changes only the preview, preserving messages and the full response', () => {
  const prose = '**Original** https://example.com/source ' + 'Details '.repeat(40);
  const finalScreen = surface('r1', 'answer', '');
  finalScreen.fallbackMarkdown = '# Final\n\n' + '**Answer** '.repeat(40);
  const contents = [
    userText('Explain', { responseId: 'r1' }),
    assistantText(prose, { responseId: 'r1' }),
    finalScreen,
  ];
  const before = structuredClone(contents);
  const [turn] = buildTurnIndex(contents);
  assert.equal(turn.responsePreview, ('Final ' + 'Answer '.repeat(40)).slice(0, 160));
  assert.equal(turn.responseText, prose.trim());
  assert.deepStrictEqual(contents, before);
});

test('preview cleans bare links, empty heading markers and Markdown before truncation', () => {
  const [turn] = buildTurnIndex([
    userText('Materials'),
    assistantText(
      '##\nhttps://example.com/' +
        'x'.repeat(200) +
        '\n## Materials\n- **Cotton**\n- [Natural latex](https://example.com/latex)',
    ),
  ]);
  assert.equal(turn.responsePreview, 'Materials Cotton Natural latex');
});

test('a final screen without descriptive text does not expose intermediate search prose', () => {
  const [turn] = buildTurnIndex([
    userText('Materials', { responseId: 'r1' }),
    assistantText('Search result', { responseId: 'r1' }),
    surface('r1', 'materials', ''),
  ]);
  assert.equal(turn.responsePreview, '');
});

test('orders multiple surfaces by output order, including repeated updates', () => {
  const turns = buildTurnIndex([
    userText('Compare', { responseId: 'r1' }),
    surface('r1', 'a', 'First'),
    surface('r1', 'b', 'Second'),
    surface('r1', 'a', 'Final'),
  ]);
  assert.deepEqual(turns[0].surfaceIds, ['b', 'a']);
  assert.equal(turns[0].responsePreview, 'Final');
});

test('retains a legacy surface link with stored replay but no streaming metadata', () => {
  const legacy = surface('r1', 'a', 'Stored answer');
  delete legacy.streaming;
  legacy.props.surfaceReplay = [
    { name: 'agentplace.a2ui.createSurface', value: { surfaceId: 'a' } },
  ];
  const [turn] = buildTurnIndex([userText('Help', { responseId: 'r1' }), legacy]);
  assert.deepEqual(turn.surfaceIds, ['a']);
  assert.equal(turn.responsePreview, 'Stored answer');
});

test('hidden, partial, and failed surfaces cannot supply a successful rail preview', () => {
  const hidden = { ...surface('r1', 'private', 'Private'), hidden: true };
  const failed = surface('r1', 'failed', 'Failed');
  const partial = surface('r1', 'partial', 'Partial');
  if (failed.streaming) {
    failed.streaming.state = 'output-error';
  }
  if (partial.streaming) {
    partial.streaming.state = 'input-streaming';
  }
  const [turn] = buildTurnIndex([userText('Help', { responseId: 'r1' }), hidden, failed, partial]);
  assert.deepEqual(turn.surfaceIds, []);
  assert.equal(turn.responsePreview, '');
});

test('voice admission and spoken text keep the current rail entry until a visual answer arrives', () => {
  const messages: AgentContent[] = [
    userText('Open', { hidden: true, responseId: 'home' }),
    surface('home', 'chart', 'Original chart'),
    userText('Sort descending', { responseId: 'voice', channel: 'voice' }),
    assistantText('I will sort it.', { responseId: 'voice' }),
  ];
  const partial = surface('voice', 'chart', 'Sorted chart');
  if (partial.streaming) {
    partial.streaming.state = 'input-streaming';
  }
  messages.push(partial);
  const pending = buildTurnIndex(messages);
  assert.equal(pending.length, 2, 'activity retains the pending request');
  assert.deepEqual(
    pending.filter(isRailTurn).map((turn) => turn.responseId),
    ['home'],
  );
  assert.equal(visibleRailTurnIndex(pending, 1), 0);

  if (partial.streaming) {
    partial.streaming.state = 'output-error';
  }
  assert.equal(buildTurnIndex(messages).filter(isRailTurn).length, 1);
  messages.push(surface('voice', 'chart', 'Sorted chart'));
  for (const content of [messages, structuredClone(messages)]) {
    const settled = buildTurnIndex(content);
    assert.equal(settled.filter(isRailTurn).length, 2);
    assert.equal(visibleRailTurnIndex(settled, 1), 1);
    assert.equal(settled[1].id, pending[1].id);
  }
});

test('voice-only turns do not displace visible rail targets or suppress typed requests', () => {
  const turns = buildTurnIndex([
    userText('Open', { hidden: true, responseId: 'home' }),
    surface('home', 'chart', 'Original'),
    userText('Thanks', { responseId: 'spoken', channel: 'voice' }),
    assistantText('You are welcome', { responseId: 'spoken' }),
    userText('Typed follow-up', { responseId: 'typed' }),
  ]);
  assert.deepEqual(
    turns.filter(isRailTurn).map((turn) => turn.responseId),
    ['home', 'typed'],
  );
  assert.equal(visibleRailTurnIndex(turns, 1), 0);
  assert.equal(visibleRailTurnIndex(turns, 2), 2);
  assert.equal(visibleRailTurnIndex([], 0), -1);
});

test('restored hidden speech cannot split a visual answer from its accepted request', () => {
  const request = userText('Sort descending', { responseId: 'voice', channel: 'voice' });
  const messages: AgentContent[] = [
    userText('Open', { hidden: true, responseId: 'home' }),
    surface('home', 'chart', 'Original'),
    userText('Sort', { hidden: true, channel: 'voice' }),
    request,
    userText('descending', { hidden: true, channel: 'voice' }),
    { ...assistantText('Okay', { hidden: true }), channel: 'voice' },
    surface('voice', 'chart', 'Sorted'),
    userText('Thanks', { hidden: true, channel: 'voice' }),
  ];
  const turns = buildTurnIndex(structuredClone(messages));
  assert.equal(turns.length, 2);
  assert.equal(turns[1].id, request.messageId);
  assert.equal(turns[1].request, 'Sort descending');
  assert.deepEqual(turns[1].surfaceIds, ['chart']);
  assert.equal(turns.filter(isRailTurn).length, 2);
});

function userText(
  content: string,
  opts?: { hidden?: boolean; responseId?: string; channel?: string },
): TextContent {
  return {
    messageId: `m${messageIdCounter++}`,
    type: ContentType.Text,
    role: 'user',
    content,
    hidden: opts?.hidden,
    responseId: opts?.responseId,
    channel: opts?.channel,
  };
}

function assistantText(
  content: string,
  opts?: { isReasoning?: boolean; responseId?: string; hidden?: boolean },
): TextContent {
  return {
    messageId: `m${messageIdCounter++}`,
    type: ContentType.Text,
    content,
    isReasoning: opts?.isReasoning,
    responseId: opts?.responseId,
    hidden: opts?.hidden,
  };
}

test('hidden narration never reaches the rail — previews show only what was shown', () => {
  const turns = buildTurnIndex([
    userText('research the rate'),
    assistantText('I am waiting for the latest results to come together.', { hidden: true }),
    assistantText('One zloty is about 27 cents.'),
  ]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].responseText, 'One zloty is about 27 cents.');
  assert.doesNotMatch(turns[0].responsePreview, /waiting for the latest/);
});

test('a user text message opens a new turn', () => {
  const messages: AgentContent[] = [userText('do you take walk-ins?')];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, 'do you take walk-ins?');
  assert.equal(turns[0].responsePreview, '');
});

test('hidden user messages open a HOME turn (the welcome page must exist)', () => {
  const messages: AgentContent[] = [
    userText('[user opened the agent]', { hidden: true, responseId: 'resp-w' }),
    assistantText('Welcome to The Studio — take a look below.'),
    userText('book me Thursday'),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].home, true);
  assert.equal(turns[0].request, ''); // synthetic request is never displayed
  assert.equal(turns[0].responseId, 'resp-w');
  assert.ok(turns[0].responseText.includes('Welcome to The Studio')); // the home page content
  assert.equal(turns[1].request, 'book me Thursday');
  assert.equal(turns[1].home, undefined);
});

test('a restored greeting stream with NO user message opens a HOME turn (bug fix — used to be dropped)', () => {
  const messages: AgentContent[] = [
    assistantText('Welcome to The Studio.', { responseId: 'resp-g' }),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].home, true);
  assert.equal(turns[0].request, '');
  assert.equal(turns[0].responseId, 'resp-g');
  assert.ok(turns[0].responseText.includes('Welcome to The Studio'));
  assert.ok(turns[0].responsePreview.includes('Welcome to The Studio'));
});

test('a visible user turn carries its request text', () => {
  const messages: AgentContent[] = [
    userText('do you take walk-ins?', { responseId: 'resp-1' }),
    assistantText('Yes — walk-ins are welcome.'),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, 'do you take walk-ins?');
  assert.equal(turns[0].home, undefined);
  assert.equal(turns[0].responsePreview, 'Yes — walk-ins are welcome.');
});

test('an agent-initiated run mid-stream (new responseId, no user message) opens its own turn', () => {
  const messages: AgentContent[] = [
    userText('book me Thursday', { responseId: 'resp-1' }),
    assistantText('Thursday has 5 open slots.', { responseId: 'resp-1' }),
    assistantText('Reminder: your appointment is tomorrow.', { responseId: 'resp-2' }),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].request, 'book me Thursday');
  assert.equal(turns[0].responseText, 'Thursday has 5 open slots.');
  assert.equal(turns[1].home, undefined);
  assert.equal(turns[1].request, '');
  assert.equal(turns[1].responseId, 'resp-2');
  assert.equal(turns[1].responseText, 'Reminder: your appointment is tomorrow.');
});

test('an optimistic id-less user message joined by its run content stays ONE turn', () => {
  const messages: AgentContent[] = [
    userText('book me Thursday'), // no responseId yet — live optimistic send
    assistantText('Thursday has 5 open slots.', { responseId: 'resp-1' }),
    assistantText('Want me to confirm it?', { responseId: 'resp-1' }),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].request, 'book me Thursday');
  assert.equal(turns[0].responseId, 'resp-1');
  assert.equal(turns[0].responseText, 'Thursday has 5 open slots. Want me to confirm it?');
});

test('assistant text accumulates into the current turn preview', () => {
  const messages: AgentContent[] = [
    userText('do you take walk-ins?'),
    assistantText('Yes — walk-ins are welcome on weekdays.'),
    assistantText('Most sessions can start within 15 minutes of arrival.'),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 1);
  assert.equal(
    turns[0].responsePreview,
    'Yes — walk-ins are welcome on weekdays. Most sessions can start within 15 minutes of arrival.',
  );
});

test('response preview is capped at 160 chars', () => {
  const long = 'x'.repeat(100);
  const messages: AgentContent[] = [
    userText('what does it cost?'),
    assistantText(long),
    assistantText(long),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].responsePreview.length, 160);
});

test('reasoning text is skipped from the preview', () => {
  const messages: AgentContent[] = [
    userText('book me Thursday'),
    assistantText('thinking about calendars...', { isReasoning: true }),
    assistantText('Thursday has 5 open slots.'),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].responsePreview, 'Thursday has 5 open slots.');
});

test('responseId is carried from the user message onto the turn', () => {
  const messages: AgentContent[] = [userText('book me Thursday', { responseId: 'resp-1' })];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].responseId, 'resp-1');
});

test('turn identities stay unique when separated groups share a responseId', () => {
  const openingRequest = userText('show financing options', { responseId: 'shared-run' });
  const firstRepeatedResponse = assistantText('CareCredit is available.', {
    responseId: 'shared-run',
  });
  const secondRepeatedResponse = assistantText('PatientFi is also available.', {
    responseId: 'shared-run',
  });
  const messages: AgentContent[] = [
    openingRequest,
    assistantText('Here are the options.', { responseId: 'shared-run' }),
    userText('[voice input]', { hidden: true, responseId: 'voice-run-1' }),
    firstRepeatedResponse,
    userText('[voice input]', { hidden: true, responseId: 'voice-run-2' }),
    secondRepeatedResponse,
  ];

  const turns = buildTurnIndex(messages);
  const repeatedRunTurns = turns.filter((turn) => turn.responseId === 'shared-run');

  assert.equal(repeatedRunTurns.length, 3);
  assert.deepEqual(
    repeatedRunTurns.map((turn) => turn.id),
    [openingRequest.messageId, firstRepeatedResponse.messageId, secondRepeatedResponse.messageId],
  );
  assert.equal(new Set(turns.map((turn) => turn.id)).size, turns.length);
});

test('turn identities remain stable when new groups enter the rail window', () => {
  const messages: AgentContent[] = [];
  for (let index = 0; index < RAIL_MAX_TURNS; index++) {
    const responseId = `run-${index}`;
    messages.push(
      userText(`Request ${index}`, { responseId }),
      assistantText(`Response ${index}`, { responseId }),
    );
  }
  const beforeAppend = buildTurnIndex(messages);

  const afterAppend = buildTurnIndex([
    ...messages,
    userText('compare monthly payments', { responseId: 'next-run' }),
    assistantText('Here is the comparison.', { responseId: 'next-run' }),
  ]);
  const beforeVisible = beforeAppend.slice(railWindowOffset(beforeAppend.length));
  const afterVisible = afterAppend.slice(railWindowOffset(afterAppend.length));

  assert.deepEqual(
    afterVisible.slice(0, -1).map((turn) => turn.id),
    beforeVisible.slice(1).map((turn) => turn.id),
  );
  assert.equal(afterVisible.length, RAIL_MAX_TURNS);
  assert.equal(afterVisible.at(-1)?.request, 'compare monthly payments');
});

test('rail selection survives prepending history and arrival of new responses', () => {
  const selected = userText('Selected', { responseId: 'selected' });
  const messages = [selected, assistantText('Answer', { responseId: 'selected' })];
  const before = buildTurnIndex(messages);
  const after = buildTurnIndex([
    userText('Older', { responseId: 'older' }),
    assistantText('Earlier answer', { responseId: 'older' }),
    ...messages,
    userText('Newer', { responseId: 'newer' }),
    assistantText('Latest answer', { responseId: 'newer' }),
  ]);
  assert.equal(selectedTurnIndex(before, selected.messageId), 0);
  assert.equal(selectedTurnIndex(after, selected.messageId), 1);
  assert.equal(selectedTurnIndex(after, null), null);
});

test('channel is carried from the user message onto the turn', () => {
  const messages: AgentContent[] = [userText('what are your hours?', { channel: 'voice' })];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].channel, 'voice');
});

test('a typed turn (no channel) carries channel undefined', () => {
  const messages: AgentContent[] = [userText('what are your hours?')];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].channel, undefined);
});

test('content before any user turn has opened is KEPT as a home turn, not dropped', () => {
  const messages: AgentContent[] = [assistantText('stray text with no turn yet')];
  const turns = buildTurnIndex(messages);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].home, true);
  assert.equal(turns[0].responseText, 'stray text with no turn yet');
});

test('responseText accumulates the full assistant text uncapped', () => {
  const long = 'x'.repeat(100);
  const messages: AgentContent[] = [
    userText('what does it cost?'),
    assistantText(long),
    assistantText(long),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].responseText.length, 201); // 100 + ' ' + 100, uncapped
  assert.equal(turns[0].responsePreview.length, 160); // preview still capped
});

test('reasoning text is skipped from responseText too', () => {
  const messages: AgentContent[] = [
    userText('book me Thursday'),
    assistantText('thinking about calendars...', { isReasoning: true }),
    assistantText('Thursday has 5 open slots.'),
  ];
  const turns = buildTurnIndex(messages);
  assert.equal(turns[0].responseText, 'Thursday has 5 open slots.');
});
