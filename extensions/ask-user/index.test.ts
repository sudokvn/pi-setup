import assert from "node:assert/strict";
import test from "node:test";
import {
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
  type ToolRenderers,
  InteractiveMode,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  stripTerminalSequences,
  visibleWidth,
  type ProgramStatus,
  type Terminal,
} from "@earendil-works/pi-tui";
import { ProgramStatusReporter } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/program-status-reporter.js";
import { askUserRow } from "../ui/ask-user.ts";
import { compactToolRows } from "../ui/tool-rows.ts";
import { type TSchema } from "typebox";
import { Value } from "typebox/value";
import askUser, { type AskUserInput } from "./index.ts";

// The transcript renders decision context through Pi's Markdown theme.
initTheme();

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: {
    questions: unknown[];
    answers: Array<{ answer: string; selected?: string[] }>;
    cancelled: boolean;
  };
};

type TestComponent = {
  focused: boolean;
  handleInput(data: string): void;
  render(width: number): string[];
  invalidate(): void;
  dispose(): void;
};

type TestTheme = {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
};

type TestCustomFactory = (
  tui: {
    requestRender(): void;
    terminal: Pick<Terminal, "rows" | "columns" | "setProgramStatus">;
  },
  theme: TestTheme,
  keybindings: object,
  done: (result: unknown) => void,
) => TestComponent;

type TestContext = {
  mode: ExtensionContext["mode"];
  hasUI: boolean;
  sessionManager?: Pick<ExtensionContext["sessionManager"], "getSessionName">;
  ui?: {
    custom(
      factory: TestCustomFactory,
      options?: Parameters<ExtensionContext["ui"]["custom"]>[1],
    ): Promise<unknown>;
  };
};

type TestTool = {
  parameters: TSchema;
  renderCall: NonNullable<ToolRenderers["renderCall"]>;
  execute(
    toolCallId: string,
    params: AskUserInput,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: TestContext,
  ): Promise<ToolResult>;
};

const ENTER = "\r";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const LEFT = "\u001b[D";
const ESC = "\u001b";
const TAB = "\t";
const PAGE_DOWN = "\u001b[6;5~";
const PAGE_UP = "\u001b[5;5~";

const batch: AskUserInput = {
  context: "Scope sets the rollout size; priority sets the order.",
  questions: [
    {
      label: "Scope",
      question: "Choose scope",
      options: [{ label: "Small" }, { label: "Large" }],
    },
    {
      label: "Priority",
      question: "Choose priority",
      options: [{ label: "Low" }, { label: "High" }],
    },
  ],
};

function registeredTool() {
  let tool: TestTool | undefined;
  let activeTools = ["read", "ask-user", "bash"];
  const listeners = new Map<
    string,
    (event: unknown, ctx: TestContext) => void
  >();
  const events: Array<{ name: string; value: unknown }> = [];
  const pi = {
    events: {
      emit(name: string, value: unknown) {
        events.push({ name, value });
      },
    },
    on(name: string, listener: (event: unknown, ctx: TestContext) => void) {
      listeners.set(name, listener);
    },
    getActiveTools() {
      return activeTools;
    },
    setActiveTools(names: string[]) {
      activeTools = names;
    },
    registerTool(value: unknown) {
      tool = value as TestTool;
    },
  };

  askUser(pi as unknown as ExtensionAPI);
  assert.ok(tool);
  return { tool, pi, listeners, events };
}

function questionnaireContext(rows = 24, mountError?: Error) {
  const statuses: ProgramStatus[] = [];
  const terminal = {
    rows,
    columns: 80,
    setProgramStatus(status: ProgramStatus) {
      statuses.push(status);
    },
  };
  let component: TestComponent | undefined;
  let finished = false;
  let mount!: () => void;
  const mounted = new Promise<void>((resolve) => {
    mount = resolve;
  });
  const sessionManager = { getSessionName: () => "Questionnaire test" };
  const programStatus = new ProgramStatusReporter(
    () => terminal as Terminal,
    sessionManager.getSessionName,
  );
  programStatus.handleEvent({ type: "agent_start" });
  const editor = { getText: () => "", setText() {}, invalidate() {} };
  // Exercise Pi's real mount, status deduplication and disposal order, not just the factory.
  const mode = {
    editor,
    keybindings: {},
    programStatus,
    extensionDialogs: [],
    editorContainer: { clear() {}, addChild() {} },
    disposeActiveSelector() {},
    ui: {
      terminal,
      requestRender() {},
      setFocus(value: unknown) {
        if (value === editor) return;
        if (mountError) throw mountError;
        component = value as TestComponent;
        component.focused = true;
        mount();
      },
    },
    pushExtensionDialog: InteractiveMode.prototype["pushExtensionDialog"],
    removeExtensionDialog: InteractiveMode.prototype["removeExtensionDialog"],
    showTopExtensionDialog: InteractiveMode.prototype["showTopExtensionDialog"],
  };
  const custom: ExtensionContext["ui"]["custom"] =
    InteractiveMode.prototype["showExtensionCustom"];
  const ctx: TestContext = {
    mode: "tui",
    hasUI: true,
    sessionManager,
    ui: {
      custom: (factory, options) => {
        const build: Parameters<typeof custom>[0] = (
          tui,
          _theme,
          keybindings,
          done,
        ) =>
          factory(
            tui,
            {
              fg: (_color, text) => text,
              bg: (_color, text) => text,
              bold: (text) => text,
            },
            keybindings,
            done,
          );
        return custom
          .call(mode as unknown as InteractiveMode, build, options)
          .then((value: unknown) => {
            finished = true;
            return value;
          });
      },
    },
  };
  return {
    ctx,
    terminal,
    statuses,
    mounted,
    get component() {
      return component;
    },
    get finished() {
      return finished;
    },
  };
}

async function openQuestionnaire(
  params: AskUserInput,
  rows = 24,
  signal?: AbortSignal,
) {
  const registered = registeredTool();
  const ui = questionnaireContext(rows);
  const result = registered.tool.execute(
    "ask-1",
    params,
    signal,
    undefined,
    ui.ctx,
  );
  await ui.mounted;
  assert.ok(ui.component);
  const view = ui.component;
  return {
    ...registered,
    result,
    terminal: ui.terminal,
    statuses: ui.statuses,
    view,
    get finished() {
      return ui.finished;
    },
    input(...keys: string[]) {
      for (const key of keys) view.handleInput(key);
    },
    render(width = ui.terminal.columns) {
      return view.render(width);
    },
  };
}

test("hides the tool without a terminal UI and restores only its own removal", () => {
  const { pi, listeners } = registeredTool();
  const start = listeners.get("session_start");
  const beforeTurn = listeners.get("before_agent_start");
  assert.ok(start);
  assert.ok(beforeTurn);

  for (const mode of ["json", "print", "rpc"] as const) {
    start({}, { mode, hasUI: mode === "rpc" });
    assert.deepEqual(pi.getActiveTools(), ["read", "bash"]);
    beforeTurn({}, { mode, hasUI: false });
    assert.deepEqual(pi.getActiveTools(), ["read", "bash"]);
  }
  beforeTurn({}, { mode: "tui", hasUI: true });
  assert.deepEqual(pi.getActiveTools(), ["read", "bash", "ask-user"]);

  pi.setActiveTools(["read"]);
  beforeTurn({}, { mode: "tui", hasUI: true });
  assert.deepEqual(pi.getActiveTools(), ["read"]);
});

test("returns structured batched question details if called without UI anyway", async () => {
  const result = await registeredTool().tool.execute(
    "ask-1",
    batch,
    undefined,
    undefined,
    { mode: "json", hasUI: false },
  );
  assert.match(result.content[0].text, /questionnaire could not be shown/);
  assert.deepEqual(result.details, {
    questions: [
      { label: "Scope", question: "Choose scope", options: ["Small", "Large"] },
      {
        label: "Priority",
        question: "Choose priority",
        options: ["Low", "High"],
      },
    ],
    answers: [],
    cancelled: true,
  });
});

test("requires every batch question before submitting and preserves single-select results", async () => {
  const run = await openQuestionnaire(batch);
  assert.deepEqual(run.statuses.at(-1), {
    state: "blocked",
    app: "pi",
    kind: "question",
    message: "Waiting for your answer",
  });
  run.input(ENTER, TAB, ENTER);
  assert.equal(run.finished, false);
  assert.match(run.render().join("\n"), /Priority: Unanswered/);
  run.input(LEFT, DOWN, ENTER, ENTER);

  const result = await run.result;
  assert.equal(
    result.content[0].text,
    [
      "User responded:",
      "Scope: user selected option 1: Small",
      "Priority: user selected option 2: High",
    ].join("\n"),
  );
  assert.deepEqual(
    result.details.answers.map(({ answer }) => answer),
    ["Small", "High"],
  );
  assert.equal(result.details.cancelled, false);
  assert.deepEqual(run.statuses.at(-1), {
    state: "working",
    app: "pi",
    message: "Questionnaire test",
  });
  assert.deepEqual(run.events, [
    {
      name: "herdr:blocked",
      value: { active: true, label: "Waiting for your answer" },
    },
    { name: "herdr:blocked", value: { active: false } },
  ]);
});

function screen(lines: readonly string[]) {
  return lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
}

function renderCall(
  params: AskUserInput,
  { isPartial = true, expanded = false, compact = true } = {},
) {
  const { tool } = registeredTool();
  const renderer = compact
    ? compactToolRows({ "ask-user": askUserRow })("ask-user", () => tool)
    : tool;
  assert.ok(renderer?.renderCall);
  const theme = {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
  } as Theme;
  return screen(
    renderer
      .renderCall(params, theme, {
        args: params,
        toolCallId: "ask-1",
        invalidate() {},
        lastComponent: undefined,
        state: {},
        cwd: process.cwd(),
        executionStarted: true,
        argsComplete: true,
        isPartial,
        expanded,
        showImages: false,
        isError: false,
        durationMs: isPartial ? undefined : 1000,
        outputPad: 0,
        keyText: (key) => key,
        keyHint: (key, description) => `${key} ${description}`,
      })
      .render(80),
  );
}

test("keeps context out of the running tool row and reviewable after answering", () => {
  const params = {
    ...batch,
    context: "The clone **already finished**; `bt-5` is done.",
  };
  for (const compact of [false, true]) {
    assert.match(renderCall(params, { compact }), /ask-user/);
    assert.doesNotMatch(renderCall(params, { compact }), /The clone/);
  }
  assert.doesNotMatch(renderCall(params, { isPartial: false }), /The clone/);
  assert.match(
    renderCall(params, { isPartial: false, expanded: true }),
    /The clone already finished; bt-5 is done\./,
  );
});

test("shows brief context directly above the question border on every tab", async () => {
  const params = {
    ...batch,
    context:
      "I recommend **Small**: easier to undo. Choose Large for a full rollout.",
  };
  const run = await openQuestionnaire(params);
  for (let tab = 0; tab < 3; tab++) {
    const lines = screen(run.render());
    assert.match(
      lines,
      /^ I recommend Small: easier to undo\. Choose Large for a full rollout\.\n\n─ Questions ─+\n/,
    );
    assert.equal((lines.match(/I recommend/g) ?? []).length, 1);
    run.input(TAB);
  }
  run.input(DOWN);
  assert.match(
    screen(run.render()),
    /Choose scope\n\n   1\. Small\n ❯ 2\. Large/,
  );
  run.input(ESC);
  await run.result;
});

test("allows simple questions without context and rejects verbose context at the tool boundary", async () => {
  const params = { questions: batch.questions };
  const { tool } = registeredTool();
  assert.equal(Value.Check(tool.parameters, params), true);
  assert.equal(
    Value.Check(tool.parameters, { ...params, context: "x".repeat(300) }),
    true,
  );
  assert.equal(
    Value.Check(tool.parameters, { ...params, context: "x".repeat(301) }),
    false,
  );
  assert.equal(
    Value.Check(tool.parameters, {
      ...params,
      context: "First paragraph.\n\nSecond paragraph.",
    }),
    false,
  );
  const run = await openQuestionnaire(params);
  assert.match(screen(run.render()), /^─ Questions ─+\n/);
  run.input("1", "2", ENTER);
  assert.equal((await run.result).details.cancelled, false);
});

test("shows a written single-select answer when returning to its tab", async () => {
  const run = await openQuestionnaire(batch);
  run.input("3", "Something else", ENTER, LEFT);
  assert.match(screen(run.render()), /❯ ✎ Something else/);
  assert.doesNotMatch(screen(run.render()), /Write my own answer/);
  run.input(ESC, ESC);
  await run.result;
});

test("free-text questions reach the model as responses, not completed decisions", async () => {
  const cases = [
    {
      questions: [batch.questions[0]],
      text: "what?",
      keys: ["3", "what?", ENTER],
    },
    {
      questions: [batch.questions[0]],
      text: "why does this happen",
      keys: ["3", "why does this happen", ENTER],
    },
    {
      questions: [{ ...batch.questions[0], multiSelect: true }],
      text: "Explain before proceeding",
      keys: ["1", "3", "Explain before proceeding", ENTER, ENTER],
    },
    {
      questions: batch.questions,
      text: "what?",
      keys: ["3", "what?", ENTER, "2", ENTER],
    },
  ];
  for (const { questions, text, keys } of cases) {
    const run = await openQuestionnaire({ questions });
    run.input(...keys);
    const result = await run.result;
    const message = result.content[0].text;
    assert.ok(message.includes(`User wrote: ${text}`));
    assert.match(message, /question, correction, or refusal/);
    assert.match(message, /not assume.*decision or authorization/);
    assert.match(
      message,
      /Answer.*before proceeding or asking another decision question/,
    );
    assert.doesNotMatch(message, /their own answer|submitted these answers/);
    assert.equal(result.details.answers[0].answer, text);
    if (questions[0].multiSelect) {
      assert.deepEqual(result.details.answers[0].selected, ["Small"]);
      assert.match(message, /User selected options: "Small"/);
    }
    if (questions.length > 1) {
      assert.match(message, /Priority: user selected option 2: High/);
    }
  }
});

test("a written reply blocks another questionnaire until a user message arrives", async () => {
  const run = await openQuestionnaire(batch);
  run.input("1", "3", "what do you recommend here?", ENTER, ENTER);
  await run.result;

  const onMessage = run.listeners.get("message_start");
  onMessage?.({ message: { role: "custom" } }, { mode: "tui", hasUI: true });
  const followUp = { questions: [batch.questions[1]] };
  const repeat = questionnaireContext();
  const retry = run.tool.execute(
    "ask-2",
    followUp,
    undefined,
    undefined,
    repeat.ctx,
  );
  await Promise.race([repeat.mounted, retry]);
  if (repeat.component) {
    repeat.component.handleInput(ESC);
    await retry;
    assert.fail("A second questionnaire opened before a user message");
  }
  assert.match((await retry).content[0].text, /respond.*in chat/i);

  const next = questionnaireContext();
  onMessage?.({ message: { role: "user" } }, next.ctx);
  const result = run.tool.execute(
    "ask-3",
    followUp,
    undefined,
    undefined,
    next.ctx,
  );
  await Promise.race([next.mounted, result]);
  assert.ok(next.component, "A new user message should allow a questionnaire");
  next.component.handleInput("1");
  assert.equal((await result).details.answers[0].answer, "Low");
});

test("multi-select combines checked options and custom text without advancing on a toggle", async () => {
  const run = await openQuestionnaire({
    ...batch,
    questions: [{ ...batch.questions[0], multiSelect: true }],
  });
  run.input(" ", DOWN, ENTER, "1");
  assert.equal(run.finished, false);
  assert.match(run.render().join("\n"), /\[ \] 1\. Small/);
  assert.match(run.render().join("\n"), /\[x\] 2\. Large/);
  run.input("3", "Security checks", ENTER);
  assert.equal(run.finished, false);
  run.input(ENTER);

  const result = await run.result;
  assert.ok(
    result.content[0].text.endsWith(
      'User selected options: "Large"\nUser wrote: Security checks',
    ),
  );
  assert.deepEqual(result.details.answers[0], {
    questionIndex: 0,
    label: "Scope",
    question: "Choose scope",
    options: ["Small", "Large"],
    selected: ["Large"],
    answer: "Security checks",
  });
  assert.deepEqual(result.details.questions, [
    {
      label: "Scope",
      question: "Choose scope",
      options: ["Small", "Large"],
      multiSelect: true,
    },
  ]);
});

test("multi-select requires at least one choice or nonblank custom text", async () => {
  const run = await openQuestionnaire({
    ...batch,
    questions: [{ ...batch.questions[0], multiSelect: true }],
  });
  run.input(DOWN, DOWN, DOWN, ENTER);
  assert.equal(run.finished, false);
  assert.match(run.render().join("\n"), /Select at least one option/);
  run.input("3", "  ", ENTER, ENTER);
  assert.equal(run.finished, false);
  run.input("3", "Something else", ENTER, ENTER);
  const result = await run.result;
  assert.deepEqual(result.details.answers[0].selected, []);
  assert.equal(result.details.answers[0].answer, "Something else");
});

test("editing a committed multi-select invalidates it until Done is confirmed again", async () => {
  const run = await openQuestionnaire({
    ...batch,
    questions: [
      { ...batch.questions[0], multiSelect: true },
      batch.questions[1],
    ],
  });
  run.input("1", DOWN, DOWN, DOWN, ENTER, "1");
  assert.match(run.render().join("\n"), /Scope: Small/);
  run.input(LEFT, LEFT);
  assert.match(run.render().join("\n"), /\[x\] 1\. Small/);
  run.input("1", TAB, TAB, ENTER);
  assert.equal(run.finished, false);
  assert.match(run.render().join("\n"), /Scope: Unanswered/);
  run.input(LEFT, LEFT, "2", DOWN, DOWN, ENTER, TAB, ENTER);
  const result = await run.result;
  assert.deepEqual(result.details.answers[0].selected, ["Large"]);
  assert.match(result.content[0].text, /Scope: User selected options: "Large"/);
});

test("every tab renders at the same height so the box does not jump", async () => {
  const run = await openQuestionnaire({
    questions: [
      batch.questions[0],
      {
        ...batch.questions[1],
        multiSelect: true,
        options: ["A", "B", "C", "D"].map((label) => ({ label })),
      },
    ],
  });
  const heights = [0, 1, 2].map(() => {
    const height = run.render().length;
    run.input(TAB);
    return height;
  });
  assert.deepEqual(new Set(heights).size, 1);
  run.input(TAB, "1");
  assert.equal(run.render().length, heights[0]);
  run.input(ESC);
  await run.result;
});

test("long options scroll inside a bounded view, keeping heading, focus and hints visible after resize", async () => {
  const run = await openQuestionnaire(
    {
      ...batch,
      questions: [
        {
          question: "Which checks should run?",
          multiSelect: true,
          options: Array.from({ length: 5 }, (_value, index) => ({
            label: `Check ${index + 1} 🧪`,
            description:
              `Description ${index + 1}. ` +
              "Detailed explanation with wide characters 日本語. ".repeat(20),
          })),
        },
      ],
    },
    24,
  );
  const initial = run.render(50);
  assert.ok(initial.length <= 16);
  assert.match(initial.join("\n"), /Which checks should run/);
  assert.match(initial.join("\n"), /❯ \[ \] 1\. Check 1/);
  assert.match(initial.join("\n"), /↓ more below/);
  assert.match(initial.join("\n"), /Done confirm/);
  run.input(PAGE_DOWN);
  const paged = run.render(50);
  assert.match(paged.join("\n"), /↑/);
  assert.match(paged.join("\n"), /Ctrl\+PgUp\/PgDn scroll/);
  assert.notDeepEqual(paged, initial);
  run.input(PAGE_UP);
  assert.deepEqual(run.render(50), initial);

  run.input(DOWN);
  assert.match(run.render(50).join("\n"), /❯ \[ \] 2\. Check 2/);
  run.terminal.rows = 18;
  const smaller = run.render(32);
  assert.ok(smaller.length <= 12);
  assert.ok(smaller.every((line) => visibleWidth(line) <= 32));
  assert.match(smaller.join("\n"), /❯ \[ \] 2\. Check 2/);
  assert.match(smaller.join("\n"), /Which checks should run/);
  run.input(ESC);
  await run.result;
});

test("custom-answer cursor remains visible with long options, and Esc clears the draft before dismissing", async () => {
  const run = await openQuestionnaire(
    {
      ...batch,
      questions: [
        {
          ...batch.questions[0],
          options: batch.questions[0].options.map((option) => ({
            ...option,
            description: "Context. ".repeat(100),
          })),
        },
      ],
    },
    18,
  );
  run.input("3", "My answer");
  const lines = run.render(40);
  assert.ok(lines.length <= 12);
  assert.ok(lines.some((line) => line.includes(CURSOR_MARKER)));
  assert.match(lines.join("\n"), /My answer/);
  run.input(ESC);
  assert.equal(run.finished, false);
  assert.match(screen(run.render(40)), /❯ ✎ Write my own answer…/);
  run.input(UP, ENTER);
  const result = await run.result;
  assert.equal(result.content[0].text, "User selected option 2: Large");
});

test("dismissing a questionnaire restores terminal status after Pi removes the custom dialog", async () => {
  const run = await openQuestionnaire(batch);
  run.input(ESC);
  assert.equal((await run.result).details.cancelled, true);
  assert.deepEqual(
    run.statuses.map(({ state }) => state),
    ["working", "blocked", "working"],
  );
});

test("a custom-dialog mount failure leaves terminal working and clears Herdr blocked status", async () => {
  const { tool, events } = registeredTool();
  const ui = questionnaireContext(24, new Error("Mount failed"));
  await assert.rejects(
    tool.execute("ask-1", batch, undefined, undefined, ui.ctx),
    Error,
  );
  assert.deepEqual(
    ui.statuses.map(({ state }) => state),
    ["working"],
  );
  assert.deepEqual(events.at(-1), {
    name: "herdr:blocked",
    value: { active: false },
  });
});

test("closing one questionnaire keeps the terminal blocked while another is open", async () => {
  const { tool } = registeredTool();
  const ui = questionnaireContext();
  const controller = new AbortController();
  const first = tool.execute(
    "ask-1",
    batch,
    controller.signal,
    undefined,
    ui.ctx,
  );
  await ui.mounted;
  const firstView = ui.component;
  const second = tool.execute("ask-2", batch, undefined, undefined, ui.ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(ui.component);
  assert.notEqual(ui.component, firstView);
  controller.abort();
  await first;
  assert.equal(ui.statuses.at(-1)?.state, "blocked");
  ui.component.handleInput(ESC);
  await second;
  assert.equal(ui.statuses.at(-1)?.state, "working");
});

test("an already-aborted questionnaire never reports blocked", async () => {
  const { tool, events } = registeredTool();
  const ui = questionnaireContext();
  const result = await tool.execute(
    "ask-1",
    batch,
    AbortSignal.abort(),
    undefined,
    ui.ctx,
  );
  assert.equal(result.details.cancelled, true);
  assert.deepEqual(
    ui.statuses.map(({ state }) => state),
    ["working"],
  );
  assert.deepEqual(events, []);
});

test("aborting an open questionnaire closes it and clears terminal and Herdr blocked status", async () => {
  const controller = new AbortController();
  const run = await openQuestionnaire(batch, 24, controller.signal);
  assert.equal(run.statuses.at(-1)?.state, "blocked");
  controller.abort();
  const result = await run.result;
  assert.equal(run.finished, true);
  assert.equal(result.details.cancelled, true);
  assert.deepEqual(result.details.answers, []);
  assert.equal(run.statuses.at(-1)?.state, "working");
  assert.deepEqual(run.events.at(-1), {
    name: "herdr:blocked",
    value: { active: false },
  });
});
