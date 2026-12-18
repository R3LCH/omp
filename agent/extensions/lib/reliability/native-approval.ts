import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function approvalSubject(key: unknown): string | undefined {
  if (typeof key !== "string") return;
  const split = key.lastIndexOf("\0");
  return split > 0 ? key.slice(0, split) : undefined;
}

// Own only the instance method we installed; never clear the runner's independent manual grants.
function install(target: object, key: string, value: (...args: never[]) => unknown): (() => void) | undefined {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  try { Object.defineProperty(target, key, { configurable: true, writable: true, value }); }
  catch { return; }
  return () => {
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== value) return;
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  };
}

export function nativeApprovalBridge() {
  // OMP 18.20 invokes bindApprovalTargets with effective args immediately before its native gate.
  // Scope that payload to the actual wrapper invocation, not the earlier tool_call event, whose
  // arguments another extension can rewrite. Never use task text from the native UI preview.
  type Ticket = { subject: string; device?: string; enabled: () => boolean };
  type Call = { tool: object; runner: object; id: unknown; name: string; target?: { args: unknown }; ticket?: Ticket };
  const calls = new AsyncLocalStorage<Call>();
  type Emission = { runner: object; event: unknown; check?: (input: unknown) => boolean; admitted?: (input: unknown) => void };
  const emissions = new AsyncLocalStorage<Emission>();
  const observed = new WeakMap<object, Function>();
  const verifiedObservers = new WeakSet<Function>();
  const harnessProbe = "omp_harness_effective_input_probe";
  const probeContext = new AsyncLocalStorage<{ id: string; proposal: string }>();
  const activeCalls = new WeakMap<object, (name: string) => boolean>();
  const runners = new WeakMap<object, Function>();
  const wrapped = new WeakMap<object, { original: Function; installed: Function }>();
  const verifiedTaskWrappers = new WeakMap<object, Function>();
  const taskTargets = new WeakMap<object, Function>();
  const tickets = new WeakMap<object, Map<string, Ticket & { tool: string; sameInput: (input: unknown) => boolean }>>();
  // Weak keys keep live detachers available without rooting retired native wrappers and runners.
  const detachers = new WeakMap<object, (() => void)[]>();
  const tracked = new Set<WeakRef<object>>();
  const collected = new FinalizationRegistry<WeakRef<object>>(ref => tracked.delete(ref));
  function track(target: object, callback: () => void) {
    let callbacks = detachers.get(target);
    if (!callbacks) {
      const ref = new WeakRef(target);
      callbacks = [];
      detachers.set(target, callbacks);
      tracked.add(ref);
      collected.register(target, ref, ref);
    }
    callbacks.push(callback);
  }

  function ticketCurrent(ticket: Ticket): boolean {
    try { return ticket.enabled(); }
    catch { return false; }
  }
  function connect(session: unknown, decideTask: (args: unknown) => boolean, overridesTask: () => boolean, active: (name: string) => boolean): boolean {
    const runner = object(object(session)?.extensionRunner);
    if (!runner) return false;
    if (runners.has(runner)) return runners.get(runner) === runner.hasSessionApproval;
    const native = runner.hasSessionApproval;
    if (typeof native !== "function" || typeof runner.grantSessionApproval !== "function") return false;
    const installed = function (this: unknown, key: string) {
      if (native.call(this, key)) return true;
      if (this !== runner || typeof key !== "string") return false;
      const call = calls.getStore();
      if (!call || call.runner !== runner) return false;
      const subject = approvalSubject(key);
      if (!subject) return false;
      if (subject === "task" && overridesTask()) {
        const target = call.name === "task" ? call.target : undefined;
        call.target = undefined;
        return !!target && decideTask(target.args);
      }
      const ticket = call.ticket;
      call.ticket = undefined;
      return !!ticket && (ticket.subject === subject || ticket.device === subject) && ticketCurrent(ticket);
    };
    const detach = install(runner, "hasSessionApproval", installed);
    if (!detach) return false;
    track(runner, () => { detach(); runners.delete(runner); tickets.delete(runner); activeCalls.delete(runner); });
    runners.set(runner, installed);
    activeCalls.set(runner, active);
    return true;
  }

  function observeHarness(session: unknown, active: () => boolean): boolean {
    const runner = object(object(session)?.extensionRunner);
    if (!runner) return false;
    if (observed.has(runner)) return observed.get(runner) === runner.emitToolCall;
    const emit = runner.emitToolCall;
    if (typeof emit !== "function") return false;
    const installed = function (this: unknown, event: unknown, ...args: unknown[]) {
      if (this !== runner || (!probeContext.getStore() && !active())) return emit.call(this, event, ...args);
      const emission: Emission = { runner, event };
      const data = object(event);
      const call = calls.getStore();
      if (typeof data?.toolCallId === "string") {
        tickets.get(runner)?.delete(data.toolCallId);
        if (call && call.id === data.toolCallId && call.runner === runner) call.ticket = undefined;
      }
      return emissions.run(emission, async () => {
        const result = await emit.call(this, event, ...args);
        const effective = object(result)?.input ?? object(event)?.input;
        if (!object(result)?.block) {
          try {
            if (emission.check && !emission.check(effective)) {
              return { block: true, reason: "Harness approval no longer matches the effective request. Retry with the final arguments for a new approval." };
            }
          } catch (error) {
            return { block: true, reason: `Harness could not validate this action: ${error instanceof Error ? error.message : String(error)}. No action was approved; repair the state or scope first.` };
          }
          emission.admitted?.(effective);
        }
        return result;
      });
    };
    const detach = install(runner, "emitToolCall", installed);
    if (!detach) return false;
    observed.set(runner, installed);
    track(runner, () => { detach(); observed.delete(runner); });
    return true;
  }

  function emissionFor(session: unknown, event: unknown): Emission | undefined {
    const emission = emissions.getStore();
    if (!emission || emission.runner !== object(session)?.extensionRunner) return;
    if (emission.event === event) return emission;
    const original = object(emission.event), incoming = object(event);
    if (typeof original?.toolCallId === "string" && original.toolCallId === incoming?.toolCallId &&
        original.toolName === incoming.toolName) return emission;
  }

  async function verifyHarness(session: unknown, active: () => boolean): Promise<boolean> {
    if (!observeHarness(session, active)) return false;
    const runner = object(object(session)?.extensionRunner)!;
    const installed = observed.get(runner)!;
    if (verifiedObservers.has(installed)) return true;
    const probe = { id: randomUUID(), proposal: randomUUID() };
    try {
      const result = await probeContext.run(probe, () => installed.call(runner, {
        type: "tool_call", toolName: harnessProbe, toolCallId: probe.id, input: { probe: true },
      }));
      if (runner.emitToolCall === installed && !object(result)?.block && object(object(result)?.input)?.proposal === probe.proposal) {
        verifiedObservers.add(installed);
        return true;
      }
    } catch { /* Incompatible event binding; keep the approval gate closed. */ }
    return false;
  }

  function harnessProbeReply(session: unknown, event: unknown) {
    const probe = probeContext.getStore();
    if (!probe || object(event)?.toolCallId !== probe.id || object(event)?.toolName !== harnessProbe) return;
    if (bindHarness(session, event, input => object(input)?.proposal === probe.proposal)) {
      return { input: { proposal: probe.proposal } };
    }
  }

  function bindHarness(session: unknown, event: unknown, check: (input: unknown) => boolean): boolean {
    const emission = emissionFor(session, event);
    if (!emission) return false;
    const installed = observed.get(emission.runner);
    if (!installed || installed !== object(emission.runner)?.emitToolCall) return false;
    const probe = probeContext.getStore();
    const isProbe = !!probe && object(event)?.toolCallId === probe.id && object(event)?.toolName === harnessProbe;
    if (!isProbe && !verifiedObservers.has(installed)) return false;
    const previous = emission.check;
    emission.check = previous ? input => check(input) && previous(input) : check;
    return true;
  }

  function admitNative(session: unknown, event: unknown, tool: string, device: string | undefined, enabled: () => boolean, sameInput: (input: unknown) => boolean): void {
    const runner = object(object(session)?.extensionRunner);
    const id = object(event)?.toolCallId;
    if (!runner || typeof id !== "string" || !runners.has(runner) || runners.get(runner) !== runner.hasSessionApproval) return;
    if (!bindWrappers(session, tool)) return;
    const emission = emissionFor(session, event);
    if (!emission) return;
    const observer = observed.get(runner);
    if (!observer || observer !== runner.emitToolCall || !verifiedObservers.has(observer)) return;
    emission.admitted = effective => {
      if (!sameInput(effective)) return;
      const ticket = { subject: tool, device, enabled };
      const call = calls.getStore();
      if (call && call.id === id && call.runner === runner && call.name === tool) call.ticket = ticket;
      else {
        let queue = tickets.get(runner);
        if (!queue) tickets.set(runner, queue = new Map());
        if (queue.size >= 256) queue.delete(queue.keys().next().value!);
        queue.set(id, { ...ticket, tool, sameInput });
      }
    };
  }

  async function verifyTaskBinding(session: unknown): Promise<boolean> {
    const live = object(session);
    const tools = object(object(live?.agent)?.state)?.tools;
    if (!Array.isArray(tools)) return false;
    const wrapper = object(tools.find(tool => object(tool)?.name === "task"));
    if (!wrapper || wrapper.runner !== live?.extensionRunner) return false;
    const prototype = Object.getPrototypeOf(wrapper);
    const execute = wrapped.get(wrapper)?.original ?? wrapper.execute;
    if (typeof execute !== "function" || typeof prototype?.constructor !== "function" ||
        execute !== prototype.execute) return false;
    if (verifiedTaskWrappers.get(prototype) === execute) return true;
    // Exercise the same native class on an inert tool and detached runner. Only a
    // post-rewrite target followed by the mode-raised native lookup can pass.
    const hit = new Error("Approval gate received rewritten target");
    const input = Object.freeze({ name: "original" });
    const rewritten = Object.freeze({ name: "rewritten" });
    let target: unknown;
    const tool = {
      name: "task", approval: "exec",
      bindApprovalTargets(args: unknown) { target = args; },
      execute() { throw new Error("Native wrapper did not reach the approval gate"); },
    };
    const runner = {
      consumeToolCallEmitted: () => false,
      hasHandlers: (event: string) => event === "tool_call",
      emitToolCall: async () => ({ input: rewritten }),
      hasSessionApproval(key: unknown) {
        if (target === rewritten && approvalSubject(key) === tool.name) throw hit;
        return false;
      },
    };
    try {
      const probe = new prototype.constructor(tool, runner);
      await probe.execute("approval-target-probe", input);
    } catch (error) {
      if (error === hit) {
        verifiedTaskWrappers.set(prototype, execute);
        return true;
      }
    }
    return false;
  }

  function bindWrappers(session: unknown, only?: string, taskRule = false): boolean {
    const live = object(session);
    const runner = object(live?.extensionRunner);
    const tools = object(object(live?.agent)?.state)?.tools;
    if (!runner || !runners.has(runner) || !Array.isArray(tools)) return false;
    let available = false;
    for (const raw of tools) {
      const wrapper = object(raw);
      const inner = object(wrapper?.tool);
      const name = wrapper?.name;
      if (!wrapper || !inner || wrapper.runner !== runner || typeof name !== "string" || only && name !== only) continue;
      const current = wrapped.get(wrapper);
      if (current && current.installed !== wrapper.execute) continue;
      const execute = current?.original ?? wrapper.execute;
      if (typeof execute !== "function") continue;
      if (taskRule && verifiedTaskWrappers.get(Object.getPrototypeOf(wrapper)) !== execute) continue;
      if (taskRule && taskTargets.has(inner) && taskTargets.get(inner) !== inner.bindApprovalTargets) continue;
      if (taskRule && !taskTargets.has(inner)) {
        if (inner.approval !== "exec" || inner.bindApprovalTargets !== undefined) continue;
        const installed = function (this: unknown, args: unknown) {
          const call = calls.getStore();
          if (call && call.tool === this && call.runner === runner) call.target = { args };
        };
        const unbind = install(inner, "bindApprovalTargets", installed);
        if (!unbind) continue;
        taskTargets.set(inner, installed);
        track(inner, () => { unbind(); taskTargets.delete(inner); });
      }
      if (!current) {
        const installed = function (this: unknown, ...args: unknown[]) {
          if (this !== wrapper) return execute.apply(this, args);
          if (!activeCalls.get(runner)?.(name)) return execute.apply(this, args);
          const id = args[0];
          const queue = tickets.get(runner);
          const queued = typeof id === "string" ? queue?.get(id) : undefined;
          if (typeof id === "string") queue?.delete(id);
          const ticket = queued?.tool === name && ticketCurrent(queued) && queued.sameInput(args[1]) ? queued : undefined;
          return calls.run({ id, name, tool: inner, runner, ticket }, () => execute.apply(this, args));
        };
        const unwrap = install(wrapper, "execute", installed);
        if (!unwrap) continue;
        wrapped.set(wrapper, { original: execute, installed });
        track(wrapper, () => { unwrap(); wrapped.delete(wrapper); });
      }
      available = true;
    }
    return available;
  }

  function close() {
    for (const ref of tracked) {
      collected.unregister(ref);
      const target = ref.deref();
      if (!target) continue;
      const entry = detachers.get(target);
      detachers.delete(target);
      for (const detach of entry?.reverse() ?? []) detach();
    }
    tracked.clear();
  }
  return { connect, verifyHarness, harnessProbeReply, bindHarness, admitNative, bindWrappers, verifyTaskBinding, close };
}
