import { useMemo } from "react";
import type {
  AgentPreferences,
  ConnectionSnapshot,
  FoundationPort,
  InterfaceLocale,
  ProviderModel,
  ProviderModelPageInput,
} from "../../packages/contracts/dist/index.js";
import {
  AgentsSettings,
  FirstModelChoice,
  useAgentSettings,
} from "../../packages/renderer/src/agents-settings.js";
import "../../packages/renderer/src/primitives.css";
import "../../packages/renderer/src/settings.css";

const services = [
  { id: "chatgpt", displayName: "ChatGPT", kind: "subscription", usageUrl: null },
  { id: "openrouter", displayName: "OpenRouter", kind: "api_key", usageUrl: null },
] as const;
const levels = [
  { name: "low", supported: true },
  { name: "medium", supported: true },
  { name: "high", supported: true },
];
/** Synthetic lists with long names, two models of the same name and a declared default effort. */
const models: Record<string, readonly ProviderModel[]> = {
  chatgpt: [
    {
      id: "gpt-6.1-sol",
      name: "GPT-6.1 Sol",
      effortSupport: "supported",
      effortLevels: levels,
      defaultEffort: "medium",
    },
    { id: "gpt-6.1-sol-mini", name: "GPT-6.1 Sol mini", effortSupport: "unknown" },
  ],
  openrouter: [
    {
      id: "moonshotai/kimi-k3.1-pro",
      name: "MoonshotAI: Kimi K3.1 Pro",
      effortSupport: "supported",
      effortLevels: levels,
      defaultEffort: "high",
    },
    {
      id: "qwen/qwen3.8-omni-flash-extended-context-preview",
      name: "Qwen: Qwen3.8 Omni Flash Extended Context Preview",
      effortSupport: "unknown",
    },
    { id: "vendor-a/research", name: "Research", effortSupport: "unknown" },
    { id: "vendor-b/research", name: "Research", effortSupport: "unknown" },
  ],
};
const snapshot = (connection: string, display_name: string): ConnectionSnapshot => ({
  connection,
  display_name,
  account_email: connection === "chatgpt" ? "researcher@example.org" : null,
  last_account_email: null,
  state: "connected",
  reason: null,
  probing: false,
  probe_id: null,
  model_list_revision: 1,
  model_count: models[connection]?.length ?? 0,
});
const snapshots = {
  chatgpt: snapshot("chatgpt", "ChatGPT"),
  openrouter: snapshot("openrouter", "OpenRouter"),
};
type Preference = AgentPreferences["preferences"][number];
const preference = (fields: Pick<Preference, "target"> & Partial<Preference>): Preference => ({
  revision: 1,
  connection: null,
  model: null,
  modelName: null,
  effort: null,
  inherit: true,
  source: "researcher",
  seedPending: false,
  ...fields,
});
const chosen = [
  preference({
    target: "default",
    connection: "chatgpt",
    model: "gpt-6.1-sol",
    modelName: "GPT-6.1 Sol",
    inherit: false,
  }),
  preference({ target: "virgilio" }),
  preference({
    target: "josefa",
    connection: "openrouter",
    model: "moonshotai/kimi-k3.1-pro",
    modelName: "MoonshotAI: Kimi K3.1 Pro",
    inherit: false,
  }),
];
/** A port with stored preferences and lists; saves never settle, so nothing changes by itself. */
function port(preferences: AgentPreferences["preferences"]): FoundationPort {
  const call = <T,>(value: T) => ({
    result: Promise.resolve({ ok: true as const, value }),
    cancel() {},
  });
  return {
    listAgentPreferences: () =>
      call({
        preferences,
        lists: services.map(({ id, kind }) => ({
          connection: id,
          kind,
          count: models[id]?.length ?? 0,
          list_revision: 1,
          updatedAt: "2026-11-28T10:00:00.000Z",
        })),
      }),
    listProviderModels: (input: ProviderModelPageInput) => {
      const all = models[input.connection] ?? [];
      const page = all.slice(input.cursor, input.cursor + input.count);
      return call({
        connection: input.connection,
        list_revision: input.list_revision,
        models: page,
        nextCursor: input.cursor + page.length,
        hasMore: input.cursor + page.length < all.length,
      });
    },
    replaceAgentPreference: () => ({ result: new Promise(() => {}), cancel() {} }),
  } as unknown as FoundationPort;
}
const agentsPort = port(chosen);
const firstPort = port([]);
function Agents({ locale }: { readonly locale: InterfaceLocale }) {
  const settings = useAgentSettings(agentsPort, true);
  return (
    <section data-case="agents" aria-label="Agents">
      <AgentsSettings
        port={agentsPort}
        settings={settings}
        locale={locale}
        connections={services}
        snapshots={snapshots}
        recoveryFocusId="agents-specimen"
        openAgent="josefa"
      />
    </section>
  );
}
function FirstQuestion({ locale }: { readonly locale: InterfaceLocale }) {
  const settings = useAgentSettings(firstPort, true);
  return (
    <section data-case="first" aria-label="First model">
      <FirstModelChoice
        port={firstPort}
        settings={settings}
        locale={locale}
        snapshot={snapshots.openrouter}
        showConnected={false}
      />
    </section>
  );
}
/** Settings › Agents and the first-model question, with no main process, credential or network. */
export function AgentsSpecimen() {
  const params = new URLSearchParams(location.search);
  const locale = (params.get("locale") ?? "en-US") as InterfaceLocale;
  useMemo(() => {
    document.documentElement.lang = locale;
    document.documentElement.dataset.appearance = params.get("theme") ?? "light";
  }, []);
  const width = Number(params.get("width") ?? 560);
  return (
    <main
      id="agents-specimen"
      className="agents-specimen settings-content"
      style={{ inlineSize: `${width}px`, padding: "16px" }}
    >
      <Agents locale={locale} />
      <FirstQuestion locale={locale} />
    </main>
  );
}
