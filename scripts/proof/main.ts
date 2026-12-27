import {
  CONTRACT_VERSION,
  createClient,
  type MarfaClient,
} from "@withmarfa/client";
import {
  check,
  Failed,
  interrupt,
  interrupted,
  statementsHeld,
} from "./check.js";
import { witnessTypeAnswers } from "./connector.js";
import { proveAdoption } from "./adoption.js";
import { proveAppleMusic } from "./apple-music.js";
import { proveAppleNotes } from "./apple-notes.js";
import { proveAppleReminders } from "./apple-reminders.js";
import { proveHolds } from "./holds.js";
import { proveGoogleCalendar } from "./google-calendar.js";
import { proveGoogleContacts } from "./google-contacts.js";
import { proveGoogleSignIn } from "./google-sign-in.js";
import { proveGoogleTasks } from "./google-tasks.js";
import { provePlugins } from "./plugins.js";
import { proveInboundRetry } from "./inbound-retry.js";
import { proveWatchCheckpoint, proveOutbound } from "./watch-checkpoint.js";
import { proveCheckpoint } from "./checkpoint.js";
import { proveControl } from "./control.js";
import { proveConnectorHost } from "./connector-host.js";
import { proveConnectionEvolution } from "./connection-evolution.js";
import { proveGitHub, proveGitHubCoverage } from "./github.js";
import { proveGitHubRelations } from "./github-relations.js";
import { proveGitHubMapping } from "./github-mapping.js";
import { proveGitHubReleases } from "./github-releases.js";
import { proveGitHubPullRequests } from "./github-pulls.js";
import { proveInbound } from "./inbound.js";
import { proveParentOf } from "./parent-of.js";
import { provePositions } from "./positions.js";
import { provePodcasts } from "./podcasts.js";
import { proveKeys } from "./keys.js";
import { proveOwnerItems } from "./owner-items.js";
import { proveRaindrop } from "./raindrop.js";
import { proveReadwise } from "./readwise.js";
import { proveReadwiseBooks } from "./readwise-books.js";
import {
  proveReadwiseFirstSync,
  proveReadwiseLimitedSync,
} from "./readwise-first-sync.js";
import { proveReadwisePartRead } from "./readwise-part-read.js";
import { proveReadwiseWithReader } from "./readwise-with-reader.js";
import { proveSandbox } from "./sandbox.js";
import { proveRss } from "./rss.js";
import { proveTags } from "./tags.js";
import { proveTodoist } from "./todoist.js";
import { proveRestoredBackup } from "./restored.js";
import { proveTodoistMapping } from "./todoist-mapping.js";
import { proveTracker } from "./tracker.js";
import { proveYoutube } from "./youtube.js";
import { ProofServer, type Booted } from "./server.js";
import {
  GROUPS,
  parseShard,
  setupStatements,
  shardOf,
  type Group,
  type GroupName,
} from "./shards.js";

interface Context {
  url: string;
  socket: string;
  marfa: MarfaClient;
  manager: MarfaClient;
  mintKey: ProofServer["mintKey"];
  updateKey: ProofServer["updateKey"];
  armFault: ProofServer["armFault"];
  expire: ProofServer["expire"];
}

// A group in `shards.ts` without a runner here, or the reverse, does not
// compile, and `scripts/test/proof-shards.test.ts` refuses a `prove` function
// that no runner calls.
const runners: Record<GroupName, (c: Context) => Promise<void>> = {
  adoption: (c) => proveAdoption(c.url, c.marfa, c.manager),
  rss: (c) => proveRss(c.marfa, c.url, c.manager),
  readwise: (c) => proveReadwise(c.marfa, c.url),
  todoist: (c) => proveTodoist(c.marfa, c.url, c.manager, c.updateKey),
  inbound: (c) => proveInbound(c.marfa, c.url, c.manager),
  keys: (c) => proveKeys(c.marfa, c.url, c.manager, c.mintKey, c.updateKey),
  tracker: (c) => proveTracker(c.marfa, c.url, c.manager, c.updateKey),
  github: (c) => proveGitHub(c.marfa, c.url, c.manager),
  "github-coverage": (c) => proveGitHubCoverage(c.url, c.manager, c.mintKey),
  "github-relations": (c) => proveGitHubRelations(c.url),
  "github-releases": (c) => proveGitHubReleases(c.marfa, c.url, c.manager),
  "github-mapping": (c) => proveGitHubMapping(c.marfa, c.url, c.manager),
  "connection-evolution": (c) => proveConnectionEvolution(c.url),
  "github-pulls": (c) => proveGitHubPullRequests(c.url),
  "parent-of": (c) => proveParentOf(c.url, c.mintKey),
  positions: (c) => provePositions(c.url, c.marfa),
  checkpoint: (c) => proveCheckpoint(c.marfa, c.url),
  "watch-checkpoint": (c) => proveWatchCheckpoint(c.marfa, c.url),
  outbound: (c) => proveOutbound(c.marfa, c.url),
  "inbound-retry": (c) => proveInboundRetry(c.url, c.marfa),
  holds: (c) => proveHolds(c.marfa, c.url, c.socket, c.mintKey),
  plugins: (c) => provePlugins(c.url, c.socket, c.mintKey),
  "google-calendar": (c) => proveGoogleCalendar(c.marfa, c.url, c.armFault),
  "google-contacts": (c) => proveGoogleContacts(c.marfa, c.url, c.armFault),
  "google-sign-in": (c) => proveGoogleSignIn(c.url, c.armFault),
  "google-tasks": (c) => proveGoogleTasks(c.marfa, c.url, c.armFault),
  youtube: (c) => proveYoutube(c.marfa, c.url, c.armFault),
  control: (c) => proveControl(c.url),
  "connector-host": (c) =>
    proveConnectorHost(c.url, c.marfa, c.manager, c.socket),
  "restored-backup": (c) => proveRestoredBackup(c.marfa, c.url, c.mintKey),
  "todoist-mapping": (c) =>
    proveTodoistMapping(c.marfa, c.url, c.manager, c.expire),
  "owner-items": (c) => proveOwnerItems(c.marfa, c.url, c.manager),
  "readwise-with-reader": (c) =>
    proveReadwiseWithReader(c.marfa, c.url, c.mintKey),
  "readwise-books": (c) => proveReadwiseBooks(c.marfa, c.url),
  "readwise-first-sync": (c) =>
    proveReadwiseFirstSync(c.marfa, c.manager, c.url),
  "readwise-limited-sync": (c) =>
    proveReadwiseLimitedSync(c.marfa, c.manager, c.url),
  "readwise-part-read": (c) => proveReadwisePartRead(c.marfa, c.url),
  sandbox: (c) => proveSandbox(c.url, c.manager),
  raindrop: (c) => proveRaindrop(c.marfa, c.url),
  "apple-music": (c) => proveAppleMusic(c.marfa, c.url),
  "apple-notes": (c) => proveAppleNotes(c.marfa, c.url),
  "apple-reminders": (c) => proveAppleReminders(c.marfa, c.url),
  tags: (c) => proveTags(c.url, c.marfa),
  podcasts: (c) => provePodcasts(c.marfa, c.url, c.manager),
};

function chosen(): Group[] {
  const named = process.argv.indexOf("--group");
  if (named !== -1) {
    const name = process.argv[named + 1];
    const group = GROUPS.find((one) => one.name === name);
    if (group === undefined) throw new Error(`${String(name)} is not a group`);
    return [group];
  }
  const at = process.argv.indexOf("--shard");
  if (at === -1) return [...GROUPS];
  const value = process.argv[at + 1];
  if (value === undefined) throw new Error("--shard names no shard");
  const { index, count } = parseShard(value);
  return shardOf(GROUPS, index, count);
}

const servers: ProofServer[] = [];
let booting: Promise<unknown> = Promise.resolve();
let stopping = false;

// Armed before the first boot, and kept armed: a signal during a boot waits
// for it to settle, so the server it started is the one stopped, and a second
// signal while that happens must not end the process with a server up.
const onSignal = (signal: NodeJS.Signals): void => {
  interrupt();
  if (stopping) return;
  stopping = true;
  console.log(`stopping on ${signal}`);
  void booting
    .catch(() => undefined)
    .then(() => Promise.all(servers.map((server) => server.stop())))
    .finally(() => process.exit(1));
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

async function boot(
  hooks = false,
): Promise<{ server: ProofServer; booted: Booted }> {
  const server = new ProofServer(undefined, hooks);
  servers.push(server);
  const starting = server.boot();
  booting = starting;
  return { server, booted: await starting };
}

function contextOf(server: ProofServer, booted: Booted): Context {
  return {
    url: booted.url,
    socket: server.socket,
    marfa: createClient({ baseUrl: booted.url, credential: booted.key }),
    manager: createClient({
      baseUrl: booted.url,
      credential: booted.managementKey,
    }),
    mintKey: (body) => server.mintKey(body),
    updateKey: (id, body) => server.updateKey(id, body),
    armFault: (name, arg) => server.armFault(name, arg),
    expire: (ids, days) => server.expire(ids, days),
  };
}

async function runGroups(groups: Group[], context: Context): Promise<void> {
  for (const group of groups) {
    const before = statementsHeld();
    await runners[group.name as GroupName](context);
    const made = statementsHeld() - before;
    if (made !== group.statements) {
      throw new Error(
        `${group.name} made ${String(made)} statements, where the proof expects ${String(group.statements)}; the count is \`statements\` in its entry in scripts/proof/shards.ts, so update it when a statement is added or removed`,
      );
    }
  }
}

try {
  const groups = chosen();
  const shared = groups.filter((group) => group.instance === "shared");
  const own = groups.filter((group) => group.instance !== "shared");
  console.log(`running ${groups.map((group) => group.name).join(", ")}`);
  if (shared.length > 0) {
    let started: { server: ProofServer; booted: Booted } | undefined;
    await check("the pinned server boots", async () => {
      started = await boot();
      return `${started.booted.server}, ${started.booted.url}`;
    });
    if (started === undefined) throw new Error("the boot answered nothing");
    const context = contextOf(started.server, started.booted);

    await check("the server speaks the client's contract", async () => {
      const { data } = await context.marfa.GET("/");
      if (data === undefined) throw new Error("the root was refused");
      if (data.contract !== CONTRACT_VERSION) {
        throw new Error(
          `contract ${String(data.contract)}, client ${String(CONTRACT_VERSION)}`,
        );
      }
      if (!data.features.includes("connectors")) {
        throw new Error(
          `features ${data.features.join(", ")} name no connectors`,
        );
      }
      return `contract ${String(data.contract)}, features include connectors`;
    });

    await check("the server answers a type's parent and its fields", () =>
      witnessTypeAnswers(context.marfa),
    );
    if (statementsHeld() !== setupStatements) {
      throw new Error(
        `the setup made ${String(statementsHeld())} statements, where the proof expects ${String(setupStatements)}`,
      );
    }
    await runGroups(shared, context);
  }
  for (const group of own) {
    const { server, booted } = await boot(group.instance === "hooks");
    console.log(`${group.name} proof server ${booted.server}`);
    await runGroups([group], contextOf(server, booted));
    await server.stop();
  }
  console.log(
    `ok   all ${String(statementsHeld())} statements held in ${String(groups.length)} groups`,
  );
} catch (error) {
  if (!(error instanceof Failed) && !interrupted()) {
    console.log(
      `FAIL the proof: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  process.exitCode = 1;
} finally {
  await Promise.all(servers.map((server) => server.stop()));
}
