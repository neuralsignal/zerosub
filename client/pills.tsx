import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import * as paseoClient from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import {
  accountTitle,
  canStandIn,
  capsAccount,
  egressText,
  formatCountdown,
  formatCredits,
  formatPercent,
  formatResetAt,
  isDisabled,
  moveProblem,
  paceVerdict,
  pillText,
  reportsUsage,
  selectionNote,
  shortLabel,
  shortWindowLabel,
} from "../shared/format";
import { FAMILY_LABEL, HAND_OFF, OTHER_FAMILY, type AccountView, type Family, type StateView } from "../shared/model";
import { setAgentAccount } from "../shared/rpc";
import { accountMenu, type MenuEntry, type MenuProps } from "./account-menu";
import { forkPopover, openCodeForkPopover } from "./fork-confirm";
import { resetPopover } from "./reset-confirm";
import { stoppedWaiting, useStore, type ZeroSubStore } from "./store";
import { controlShown, subscribeControlShown } from "./control-visibility";

/**
 * The pill's popover pads nothing itself: the menu and the confirmations it opens pad their root as
 * Paseo's popovers do, and keep the width of the Account control's menu off a phone.
 */
const POPOVER = { padding: 12, compactPadding: 16, minWidth: 280, maxWidth: 420 };

/** A little longer than the daemon keeps its list of agents (`AGENT_LIST_MS` in server/service.ts). */
const AGENT_LIST_SETTLE_MS = 3_500;

/**
 * Paseo 0.20's composer pill items, as far as the account pill uses them. The plugin SDK this
 * builds against (0.9.1) doesn't list them.
 */
interface PillItemProps extends PluginHostProps {
  agentId: string;
  /** Anchored to this pill on wide layouts; a bottom sheet on compact layouts. */
  openPopover(Content: ComponentType<MenuProps>): void;
}

interface PillItems {
  addComposerPillItem(item: { id: string; title: string; Component: ComponentType<PillItemProps> }): () => void;
}

interface ComposerPillProps {
  icon: string;
  label: string;
  title?: string;
  onPress(): void;
}

type UseComposers = (selector: { agentId: string }) => readonly { agent: { provider: string | null } }[];

interface TrackedAgent {
  id: string;
  provider: string;
}

/** Where an agent stands, as its pill and its menu both read it. */
interface Standing {
  family: Family;
  accounts: AccountView[];
  route: StateView["agents"][number] | undefined;
  current: AccountView;
  offerReset: boolean;
  /** The provider a stopped chat can carry on with; null for Pi. */
  other: Family | null;
  offerFork: boolean;
  /** "Continue on OpenCode" by hand: a Claude agent on a host that has OpenCode. */
  offerOpenCode: boolean;
  /** Accounts at their limit can't be picked. */
  autoSwitch: boolean;
}

/** A move asked for from the menu: to an account, or (`null`) back to following the default. */
interface Move {
  accountId: string | null;
  label: string;
}

/** Says `move` is under way until `answer` settles. */
type MoveStarted = (move: Move, answer: Promise<unknown>) => void;

/**
 * A composer pill for each Claude/Codex agent on screen, showing the account it runs on. Tapping it
 * opens a menu of that provider's accounts, anchored to that pill. Pills only appear once a provider
 * has more than one account, so a single-account setup looks exactly like stock Paseo. With
 * `inComposer`, the Account control in the composer shows the account instead, and a pill appears
 * only to offer a way out of a limit. While `keepComposerPill` is on (the default): the pill steps
 * back only while the control is on screen, and shows where it isn't (a composer too narrow for it,
 * which Paseo then moves to the composer's sheet, as on a phone), so the account shows once either way.
 */
export function contributePills(client: PluginClientContext, store: ZeroSubStore, inComposer = false): () => void {
  const { ComposerPill } = paseoUi as unknown as { ComposerPill: ComponentType<ComposerPillProps> };
  /** Moves asked for from a menu and not answered yet, by agent. */
  const moves = new Map<string, Move>();
  /** Agents whose account has been looked up as their pill first mounted. */
  const lookedUp = new Set<string>();
  const movesChanged = new Set<() => void>();
  const subscribeMoves = (listener: () => void) => {
    movesChanged.add(listener);
    return () => void movesChanged.delete(listener);
  };
  const setMove = (agentId: string, move: Move | null) => {
    if (move) moves.set(agentId, move);
    else moves.delete(agentId);
    for (const listener of [...movesChanged]) listener();
  };

  const moveStarted =
    (agentId: string): MoveStarted =>
    (move, answer) => {
      setMove(agentId, move);
      // Until the state after it is in, so the pill doesn't show the old account again for a moment.
      void answer
        .catch(() => undefined)
        .then(() => store.refresh())
        .finally(() => {
          if (moves.get(agentId) === move) setMove(agentId, null);
        });
    };

  function AccountPill({ agentId, openPopover }: PillItemProps) {
    const { useComposers } = paseoClient as unknown as { useComposers: UseComposers };
    const provider = useComposers({ agentId })[0]?.agent.provider ?? null;
    const { state } = useStore(store);
    const moving = useSyncExternalStore(subscribeMoves, () => moves.get(agentId) ?? null);
    // A control coming on screen or going off it decides whether this agent gets the pill.
    useSyncExternalStore(subscribeControlShown, () => controlShown(agentId));
    // The menu is handed to Paseo as it opens and reads the store itself (see `accountMenu`).
    const Menu = useMemo(
      () => (provider ? padded(pillMenu(client, store, { id: agentId, provider }, moveStarted(agentId), inComposer)) : null),
      [agentId, provider],
    );
    const routed = Boolean(provider && state?.providers[provider]);
    const known = Boolean(state?.agents.some((entry) => entry.agentId === agentId));
    useEffect(() => {
      if (!routed || known || lookedUp.has(agentId)) return;
      lookedUp.add(agentId);
      // A new agent may have been routed by the daemon a moment ago; fetch its account. The daemon's
      // list of agents can be a few seconds old, so look again once it's renewed.
      void store.refresh({ fresh: true });
      const again = setTimeout(() => void store.refresh({ fresh: true }), AGENT_LIST_SETTLE_MS);
      return () => clearTimeout(again);
    }, [agentId, routed]);
    const standing = state && provider ? standingOf(state, { id: agentId, provider }, inComposer) : null;
    if (!state || !standing || !Menu) return null;
    const face = faceFor(state, standing, moving);
    return <ComposerPill icon={face.icon} label={face.label} title={face.title} onPress={() => openPopover(Menu)} />;
  }

  try {
    return (client as unknown as PillItems).addComposerPillItem({ id: "account", title: "Account", Component: AccountPill });
  } catch (error) {
    console.warn("[ZeroSub] could not add account pill", error);
    return () => {};
  }
}

/** `Menu` inside the padding and width the pill's popover leaves to it. */
export function padded(Menu: ComponentType<MenuProps>): ComponentType<MenuProps> {
  return function PaddedMenu(props: MenuProps) {
    const { compact } = props.layout;
    return (
      <View style={compact ? { padding: POPOVER.compactPadding } : { padding: POPOVER.padding, minWidth: POPOVER.minWidth, maxWidth: POPOVER.maxWidth }}>
        <Menu {...props} />
      </View>
    );
  };
}

/**
 * `agent`'s menu. Made here rather than in a loop: Hermes on the phone scopes `let` and `const` to
 * the function, not the block, so a closure made in a loop sees the loop's last agent.
 */
function pillMenu(client: PluginClientContext, store: ZeroSubStore, agent: TrackedAgent, moveStarted: MoveStarted, inComposer: boolean) {
  return accountMenu(store, (state) => {
    const standing = standingOf(state, agent, inComposer);
    return standing ? menuEntries(client, store, state, standing, agent, moveStarted) : [];
  });
}

/**
 * The account button's menu for `agent`, for the Account control to open in its place
 * where the control shows instead of the button (see composer-item.tsx). The menu is whole there:
 * nothing steps back for the control it opens from.
 */
export function agentMenu(client: PluginClientContext, store: ZeroSubStore, agent: TrackedAgent) {
  // The control reads a move under way from the state, so it only needs that refreshed.
  const moveStarted: MoveStarted = (_move, answer) => void answer.catch(() => undefined).then(() => store.refresh());
  return pillMenu(client, store, agent, moveStarted, false);
}

/** Where `agent` stands, or null when it gets no pill; `inComposer` as for `contributePills`. */
function standingOf(state: StateView, agent: TrackedAgent, inComposer: boolean): Standing | null {
  if (!state.showComposerPill) return null;
  const family = state.providers[agent.provider];
  if (!family) return null;
  const accounts = state.accounts.filter((account) => account.family === family);
  const route = state.agents.find((entry) => entry.agentId === agent.id);
  const current =
    accounts.find((account) => account.id === route?.accountId) ??
    accounts.find((account) => account.isDefault) ??
    accounts[0];
  if (!current) return null;
  // A banked reset is worth offering right where the agent stopped, even with a single account. A
  // signed-out account can't spend one (the server refuses), though its usage still lists them.
  const resets = current.usage?.resets ?? null;
  const offerReset = !current.ceilingHit && resets !== null && current.status !== "signed_out" && (current.status === "limited" || resets.usableNow);
  // With no account of this provider left to move the work to, it can carry on with the other
  // provider, on an account the server would pick for it. Either way an API account counts only when
  // API accounts may stand in: otherwise the server never moves work onto one.
  const other = OTHER_FAMILY[family];
  const standsIn = (account: AccountView) => canStandIn(account, state.paidApiFallback ?? false);
  const offerFork =
    other !== null &&
    current.status === "limited" &&
    !accounts.some(standsIn) &&
    state.accounts.some((account) => account.family === other && standsIn(account));
  // OpenCode is a harness, not an account: any Claude agent can continue there by hand, however its
  // accounts are doing and whether or not automatic forking is on, once this host has OpenCode. Even a
  // single ready account gets the pill for that entry; Codex still only shows a pill with two accounts or a way out of a limit.
  const offerOpenCode = family === "claude" && state.openCodeAvailable;
  if (accounts.length < 2 && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;
  // Where the composer has the Account control (see composer-item.tsx), the account stays there for
  // a running agent too. The button is then only for what a control can't offer, each needing a
  // confirmation: continuing on OpenCode, or the way out of a limit. Or it stands in for an agent
  // the control can't show for. While `keepComposerPill` is on, only while the control is
  // on screen, so the account shows once whether or not the composer has room for the control.
  const control = inComposer && state.agentMetadata && route?.inComposer !== false;
  const stepsBack = control && (!state.keepComposerPill || controlShown(agent.id));
  if (stepsBack && !(offerOpenCode || (current.status === "limited" && (offerReset || offerFork)))) return null;

  return { family, accounts, route, current, offerReset, other, offerFork, offerOpenCode, autoSwitch: state.autoSwitch };
}

/**
 * The pill's label, tooltip and icon. The pill is 160 points wide at most: room for the usage, not
 * the account too, and the usage only without its percent signs (`5h 17 · 7d 37`; with them the
 * second window is cut off). So the tooltip has both: the provider and the account first (`Claude
 * account: work`), then a line a window counting down as the menu does, and the address Anthropic
 * sees the agent's requests come from now, as Claude Code's status line shows it. The pill renders
 * them again as the store polls. While a move is under way, from here (`moving`) or on the daemon, the pill names both
 * accounts instead. The icon is the same for every provider (see `accountTitle`).
 */
function faceFor(state: StateView, { family, accounts, route, current }: Standing, moving: Move | null): { label: string; title: string; icon: string } {
  const now = Date.now();
  const icon = current.status === "limited" ? "CircleAlert" : "CircleUserRound";
  const target = moving && (moving.accountId ?? accounts.find((account) => account.isDefault)?.id);
  if (moving && target !== current.id && !route?.pendingAccountId) {
    return { label: `${shortLabel(current, 12)} → ${shortLabel(moving, 12)}`, title: `${accountTitle(family)}: moving to ${moving.label}…`, icon };
  }
  return { label: pillLabel(state, current, route, now), title: pillTitle(state, current, route, now), icon };
}

/**
 * What the account button says: the account's usage without percent signs (`5h 17 · 7d 37`), else
 * its name, or both accounts while a move is under way. The Account control says the same
 * for a running agent (see composer-item.tsx).
 */
export function pillLabel(state: StateView, current: AccountView, route: StateView["agents"][number] | undefined, now: number): string {
  const running = route?.pendingAccountId ? state.accounts.find((account) => account.id === route.pendingAccountId) : undefined;
  const text = pillText(current, running ?? null, route?.waiting ?? (state.canReopen ? "idle" : "restart"));
  const windows = running ? [] : shownWindows(current, now);
  return windows.length > 0 ? windows.map(({ name, percent }) => `${name} ${formatPercent(percent).slice(0, -1)}`).join(" · ") : text.label;
}

/**
 * What the account button's tooltip says outside a move started here: the Account control
 * says the same for a running agent (see composer-item.tsx).
 */
export function pillTitle(state: StateView, current: AccountView, route: StateView["agents"][number] | undefined, now: number): string {
  const running = route?.pendingAccountId ? state.accounts.find((account) => account.id === route.pendingAccountId) : undefined;
  const text = pillText(current, running ?? null, route?.waiting ?? (state.canReopen ? "idle" : "restart"));
  const windows = running ? [] : shownWindows(current, now);
  return titleFor(text.title, windows, running ?? current, now);
}

/** The button's tooltip: the account, a line per window, and the address Anthropic sees. */
function titleFor(first: string, windows: ReturnType<typeof shownWindows>, account: AccountView, now: number): string {
  const details = windows.map(({ name, percent, resetsAt }) => {
    const at = formatResetAt(resetsAt, now);
    return `${name} ${formatPercent(percent)}${at ? ` · resets in ${formatCountdown(resetsAt, now)} (${at})` : ""}`;
  });
  const ip = egressText(account.egress, now);
  return [first, ...details, ...(ip ? [ip] : [])].join("\n");
}

/** The agent's menu: the provider's accounts, a way out when it's stuck on a limit, and the rest. */
function menuEntries(
  client: PluginClientContext,
  store: ZeroSubStore,
  state: StateView,
  { family, accounts, route, current, offerReset, other, offerFork, offerOpenCode, autoSwitch }: Standing,
  agent: TrackedAgent,
  moveStarted: MoveStarted,
): MenuEntry[] {
  const choose = (accountId: string | null, to: string) => async () => {
    const answer = store.rpc(setAgentAccount, { agentId: agent.id, accountId });
    moveStarted({ accountId, label: to }, answer);
    const summary = await answer.catch((error: unknown) => {
      // The move goes on without Paseo waiting for it, and the pill shows it under way.
      if (stoppedWaiting(error)) return null;
      throw error;
    });
    // The menu shows what an action throws: here, that the agent couldn't be reloaded.
    const problem = summary && moveProblem(summary, to);
    if (problem) throw new Error(problem);
  };

  // Codex threads can't change accounts in place; continue in this task's tab for that account.
  const movable = route?.movable ?? true;
  // Grok conversations stay on their account: the others are listed, not offered.
  const stays = !movable && !HAND_OFF[family];
  const now = Date.now();
  const items: MenuEntry[] = accounts.map((account, index) => ({
    kind: "item",
    id: `account-${index}`,
    title: account.id === current.id || movable || stays ? accountName(state, account, now) : family === "antigravity" ? `Switch to ${account.label}` : `Continue on ${account.label}`,
    detail: usageLine(account, now),
    icon: account.id === current.id ? "CircleCheck" : movable || stays ? "Circle" : "ArrowRightLeft",
    // With automatic switching on, an account at its limit would only pass the agent on (the server refuses it too).
    disabled:
      stays ||
      account.status === "signed_out" ||
      isDisabled(account) ||
      (autoSwitch && account.status === "limited") ||
      account.id === current.id,
    behavior: { kind: "action", onPress: choose(account.id, account.label) },
  }));
  // When the agent is stuck on a limit, a way out is the most useful thing in the menu.
  const wayOut: MenuEntry[] = [];
  const resets = current.usage?.resets ?? null;
  if (offerReset && resets) {
    const entry: MenuEntry = {
      kind: "item",
      id: "use-reset",
      title: `Use a banked reset on ${current.label} (${resets.available} left)…`,
      icon: "TimerReset",
      behavior: { kind: "popover", Content: resetPopover(store, current.id, agent.id) },
    };
    if (current.status === "limited") wayOut.push(entry);
    else items.push(entry);
  }
  if (offerFork && other) {
    wayOut.push({
      kind: "item",
      id: "fork-other",
      title: `Continue on ${FAMILY_LABEL[other]} (new agent)…`,
      icon: "GitFork",
      behavior: { kind: "popover", Content: forkPopover(store, agent.id, family, other) },
    });
  }
  if (wayOut.length > 0) items.unshift(...wayOut, { kind: "separator", id: "way-out-divider" });
  if (offerOpenCode) {
    items.push({
      kind: "item",
      id: "fork-opencode",
      title: "Continue on OpenCode (new agent)…",
      icon: "Bot",
      behavior: { kind: "popover", Content: openCodeForkPopover(store, agent.id) },
    });
  }
  const note = selectionNote(route?.selectionReason);
  if (note) {
    items.push({
      kind: "item", id: "selection-reason",
      title: `Started here: ${note.toLowerCase()}`,
      icon: "Info", disabled: true, behavior: { kind: "action", onPress() {} },
    });
  }
  if (stays) {
    items.push({
      kind: "item", id: "stays",
      title: `${FAMILY_LABEL[family]} conversations stay on their account; new agents follow your pick`,
      icon: "Info", disabled: true, behavior: { kind: "action", onPress() {} },
    });
  }
  items.push({ kind: "separator", id: "manage-divider" });
  if (route?.pinned && movable) {
    const fallback = accounts.find((account) => account.isDefault);
    items.push({
      kind: "item",
      id: "follow-default",
      title: fallback ? `Follow default (${fallback.label})` : "Follow default",
      icon: "Undo2",
      behavior: { kind: "action", onPress: choose(null, fallback?.label ?? "the default account") },
    });
  }
  items.push({
    kind: "item",
    id: "manage",
    title: "Manage accounts…",
    icon: "Users",
    behavior: {
      kind: "action",
      onPress() {
        client.openSurface("accounts");
      },
    },
  });
  return items;
}

/**
 * An account's usage, under its name in the menu: "5h 4% ↻2h40m · 7d 24% ↻1d17h", for each window
 * that stops the whole account and how long until it resets, then any ChatGPT credits. With no
 * reading (it failed, or there's none yet) the windows are there, empty, so every entry reads alike;
 * an account the provider reports no usage for (an API account, a Grok or Cursor account, any Pi
 * account; see `reportsUsage`) has none.
 */
export function usageLine(account: AccountView, now: number): string | null {
  const windows = shownWindows(account, now);
  const credits = account.status === "signed_out" ? null : (account.usage?.credits ?? null);
  const creditsText = credits ? ` · ${formatCredits(credits)}` : "";
  if (windows.length === 0) return reportsUsage(account) ? `5h – · 7d –${creditsText}` : null;
  return (
    windows
      .map(({ name, percent, resetsAt }) => {
        const left = formatCountdown(resetsAt, now);
        return `${name} ${formatPercent(percent)}${left ? ` ↻${left}` : ""}`;
      })
      .join(" · ") + creditsText
  );
}

/** The account, and why it can't be used, if it can't. */
export function accountName(state: StateView, account: AccountView, now: number): string {
  if (account.status === "signed_out") return `${account.label} (signed out${account.disabled ? ", disabled" : ""})`;
  if (isDisabled(account)) return `${account.label} (disabled)`;
  if (account.status === "limited") {
    const windows = shownWindows(account, now);
    // A full window says it already.
    if (windows.some((usageWindow) => usageWindow.percent >= 100)) return account.label;
    // With no reading to say when, the limit's own end does.
    const until = windows.length > 0 ? null : formatCountdown(account.limitedUntil, now);
    return `${account.label} (limit reached${until ? ` ↻${until}` : ""})`;
  }
  // While new agents are spread by pace: how this account stands for the next one.
  if (account.pace) {
    const verdict = paceVerdict(account.pace, state.pacedNext?.[account.family] === account.id);
    return `${account.label} (${verdict.charAt(0).toLowerCase()}${verdict.slice(1)})`;
  }
  return account.label;
}

/**
 * The windows that stop the whole account, as a full "Weekly · Opus" doesn't, as they stand at
 * `now`. None for a signed-out account, whose last reading may be long gone.
 */
function shownWindows(account: AccountView, now: number): { name: string; percent: number; resetsAt: string | null }[] {
  if (account.status === "signed_out" || !account.usage) return [];
  return account.usage.windows.filter(capsAccount).map((usageWindow) => ({
    name: shortWindowLabel(usageWindow.label),
    // Past its reset, a window starts again from nothing; the next reading says how much since.
    percent: usageWindow.resetsAt && Date.parse(usageWindow.resetsAt) <= now ? 0 : usageWindow.usedPercent,
    resetsAt: usageWindow.resetsAt,
  }));
}
