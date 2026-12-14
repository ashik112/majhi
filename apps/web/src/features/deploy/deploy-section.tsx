import type { DeployEnvironment, DeployTier, ProjectView } from "@majhi/shared";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, MessageSquare, Terminal, X } from "lucide-react";
import { useState } from "react";
import { HostGlyph } from "@/components/host-glyph";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { DetailSection } from "@/components/ui/list-detail";
import { Segmented } from "@/components/ui/segmented";
import { RowsSkeleton } from "@/components/ui/skeleton";
import { Dot } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import { useBoss } from "@/features/boss/boss-context";
import { useProjectCards } from "@/lib/card-queries";
import { cn } from "@/lib/cn";
import {
  useDeployVia,
  useDeployView,
  useRestoreEnvironment,
  useSetEnvironments,
} from "@/lib/deploy-queries";
import { useWiki, useWikiUpdate } from "@/lib/wiki-queries";
import { DEPLOY_PAGE_ID, lastReached, reachedLook, runHost, runsLine } from "./deploy-model";
import { SshDeployDialog, sshRunOf } from "./ssh-deploy-dialog";
import { TaskLink } from "./task-link";

const TIERS: readonly { value: DeployTier; label: string }[] = [
  { value: "staging", label: "Staging" },
  { value: "production", label: "Production" },
];

/** Earlier deploys of an environment shown under its row. */
const HISTORY_SHOWN = 8;

/** Opens the project's deploy page in the wiki, or writes it first when the wiki has none. */
function DeployPageButton({ project }: { project: ProjectView }) {
  const wiki = useWiki(project.org, project.id);
  const build = useWikiUpdate();
  const navigate = useNavigate();
  const toast = useToast();
  const has = wiki.data?.pages.some((p) => p.id === DEPLOY_PAGE_ID) ?? true;
  // No pages at all: the page needs the wiki first, so the button builds the whole project's wiki.
  const built = (wiki.data?.pages.length ?? 1) > 0;
  if (has || wiki.data?.enabled === false) {
    return (
      <Button asChild size="sm">
        <Link to="/wiki" search={{ org: project.org, project: project.id, id: DEPLOY_PAGE_ID }}>
          Deploy page
        </Link>
      </Button>
    );
  }
  return (
    <Button
      size="sm"
      disabled={build.isPending}
      onClick={() =>
        build.mutate(
          built
            ? { org: project.org, project: project.id, page: DEPLOY_PAGE_ID }
            : { org: project.org, project: project.id },
          {
            onSuccess: () =>
              void navigate({
                to: "/wiki",
                search: built
                  ? { org: project.org, project: project.id, id: DEPLOY_PAGE_ID }
                  : { org: project.org, project: project.id },
              }),
            onError: (error) =>
              toast(built ? "Could not write the deploy page" : "Could not build the wiki", {
                detail: error.message,
                tone: "error",
              }),
          },
        )
      }
    >
      {build.isPending ? "Writing..." : built ? "Write deploy page" : "Build the wiki"}
    </Button>
  );
}

/** What the captain is asked to do when a project has no environments: read how it deploys, then propose them. */
export function setupDeploysAsk(project: string): string {
  return `Set up deploys for ${project}. Read its Deploys wiki page and its CI files, then add its environments with the branch each deploys from, its check address and, when its CI reads the environment's .env from a GitLab CI/CD variable, that variable's name (envVariable), in the order they go live. Add them as production; I can switch a tier to staging on its row. Tell me what you found in a line or two.`;
}

/** What the captain is asked when the owner adds a place to deploy: the owner fills in where. */
export function addEnvironmentAsk(project: string): string {
  return `Add a new deploy environment to ${project}: <name, server or platform, branch>. If its CI has no job for it yet, write the job in a task for me to review, then add the environment.`;
}

/** Where the project is deployed: one row per environment with its branch and check address, and what reached it last. */
/** The host a CI file belongs to, as the switch names it. */
function hostOfFile(file: string): string {
  if (file.startsWith(".github/")) return "GitHub";
  if (file.startsWith(".gitlab")) return "GitLab";
  if (file.startsWith("bitbucket")) return "Bitbucket";
  return file;
}

export function DeploySection({ project }: { project: ProjectView }) {
  const view = useDeployView(project.id);
  const boss = useBoss();
  const found = useProjectCards().data?.get(project.id)?.deploy ?? [];
  const [open, setOpen] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  /** The environment whose server command is edited; null: a new one. */
  const [commanding, setCommanding] = useState<string | null>();
  const setTier = useSetEnvironments();
  const remove = useSetEnvironments();
  const restore = useRestoreEnvironment();
  const via = useDeployVia();
  const toast = useToast();
  const commandDialog = (environments: readonly DeployEnvironment[]) =>
    commanding === undefined ? null : (
      <SshDeployDialog
        project={project}
        environments={environments}
        env={commanding === null ? undefined : environments.find((e) => e.env === commanding)}
        onClose={() => setCommanding(undefined)}
      />
    );
  const removedLine = (names: readonly string[]) =>
    names.length === 0 ? null : (
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-fg-faint">
        <span>Removed:</span>
        {names.map((name) => (
          <span key={name} className="flex items-center gap-1">
            <span className="font-mono">{name}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={restore.isPending}
              title={`majhi reads ${name} from the CI files again and may deploy there`}
              onClick={() =>
                restore.mutate(
                  { project: project.id, env: name },
                  {
                    onSuccess: (view) =>
                      toast(
                        view.environments.some((e) => e.env === name)
                          ? `Added ${name} back`
                          : `${name} is no longer removed, but the CI files do not describe it. Ask the captain to set it up.`,
                      ),
                    onError: (error) =>
                      toast(`Could not add ${name} back`, { detail: error.message, tone: "error" }),
                  },
                )
              }
            >
              Add back
            </Button>
          </span>
        ))}
      </div>
    );

  if (view.isPending) {
    return (
      <DetailSection title="Deploys" className="pb-3">
        <RowsSkeleton rows={2} height={36} />
      </DetailSection>
    );
  }
  if (view.isError) {
    return (
      <DetailSection title="Deploys" className="pb-3">
        <p role="alert" className="text-sm text-red text-pretty">
          {view.error.message}
        </p>
      </DetailSection>
    );
  }
  const { environments, history, removed } = view.data;
  if (environments.length === 0) {
    return (
      <DetailSection title="Deploys" className="pb-3">
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-sm text-fg-faint text-pretty">
            {found.length > 0
              ? `No environments yet. The repo has ${found.join(", ")}.`
              : "No environments yet."}
          </p>
          <Button
            size="sm"
            onClick={() => boss.show({ org: project.org, draft: setupDeploysAsk(project.id) })}
          >
            <MessageSquare aria-hidden="true" />
            Set up deploys
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setCommanding(null)}>
            <Terminal aria-hidden="true" />
            Server command
          </Button>
        </div>
        {removedLine(removed)}
        {commandDialog(environments)}
      </DetailSection>
    );
  }
  const now = Date.now();
  return (
    <DetailSection
      title="Deploys"
      className="pb-3"
      actions={
        <span className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            title="Ask the captain to add a place this project deploys to, or to write the CI for it"
            onClick={() => boss.show({ org: project.org, draft: addEnvironmentAsk(project.id) })}
          >
            <MessageSquare aria-hidden="true" />
            Add environment
          </Button>
          <Button
            size="sm"
            variant="ghost"
            title="Add an environment that deploys by a command on one of the workspace's SSH servers"
            onClick={() => setCommanding(null)}
          >
            <Terminal aria-hidden="true" />
            Server command
          </Button>
          <DeployPageButton project={project} />
        </span>
      }
    >
      <ul aria-label={`Environments of ${project.id}`} className="flex flex-col">
        {environments.map((environment) => {
          const reached = lastReached(history, environment.env);
          const first = reached?.runs[0];
          const look = reached === undefined ? undefined : reachedLook(reached, now);
          const earlier = history
            .filter((r) => r.env === environment.env && r.state !== "planned" && r.state !== "held")
            .slice(0, HISTORY_SHOWN);
          const expanded = open === environment.env;
          return (
            <li key={environment.env} className="border-t border-line first:border-t-0">
              <div className="grid min-h-11 grid-cols-[minmax(0,148px)_auto_minmax(0,1fr)_auto_auto_auto] items-center gap-3 py-1 text-sm">
                <span className="flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`History of ${environment.env}`}
                    title={earlier.length === 0 ? "Nothing deployed yet" : "Show the history"}
                    disabled={earlier.length === 0}
                    onClick={() => setOpen(expanded ? undefined : environment.env)}
                    className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-xs text-fg-faint hover:bg-raised hover:text-fg disabled:cursor-default disabled:opacity-40"
                  >
                    <ChevronRight
                      aria-hidden="true"
                      className={cn("size-3.5 transition-transform duration-150", expanded && "rotate-90")}
                    />
                  </button>
                  {environment.env !== "staging" && environment.env !== "production" && (
                    <span className="truncate font-mono text-fg" title={environment.env}>
                      {environment.env}
                    </span>
                  )}
                </span>
                <Segmented<DeployTier>
                  label={`Tier of ${environment.env}`}
                  value={environment.tier}
                  segments={TIERS}
                  onChange={(tier) => {
                    if (tier === environment.tier) return;
                    setTier.mutate(
                      {
                        project: project.id,
                        environments: environments.map((e) =>
                          e.env === environment.env ? { ...e, tier } : e,
                        ),
                      },
                      {
                        onError: (error) =>
                          toast("Could not change the tier", { detail: error.message, tone: "error" }),
                      },
                    );
                  }}
                />
                <span className="flex min-w-0 items-center gap-3 font-mono text-xs text-fg-soft">
                  {environment.recipe !== undefined && (environment.recipe.via?.length ?? 0) > 1 && (
                    <Segmented<string>
                      label={`What deploys ${environment.env}`}
                      value={environment.recipe.from.file}
                      segments={(environment.recipe.via ?? []).map((file) => ({
                        value: file,
                        label: hostOfFile(file),
                      }))}
                      onChange={(file) => {
                        if (file === environment.recipe?.from.file) return;
                        via.mutate(
                          { project: project.id, env: environment.env, file },
                          {
                            onSuccess: () => toast(`${environment.env} deploys through ${hostOfFile(file)}`),
                            onError: (error) =>
                              toast("Could not switch", { detail: error.message, tone: "error" }),
                          },
                        );
                      }}
                    />
                  )}
                  <span className="shrink-0">{environment.branch ?? project.base ?? "base branch"}</span>
                  {environment.check !== undefined && (
                    <span className="min-w-0 truncate text-fg-faint" title={environment.check}>
                      {environment.check}
                    </span>
                  )}
                </span>
                <span className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-fg-faint">
                  {first !== undefined && reached !== undefined && (
                    <>
                      <HostGlyph host={runHost(first)} className="size-3.5" />
                      <span className="max-w-40 truncate font-mono" title={runsLine(reached.runs)}>
                        {runsLine(reached.runs)}
                      </span>
                    </>
                  )}
                  {look !== undefined && (
                    <>
                      <Dot tone={look.tone} size={6} />
                      {look.text}
                    </>
                  )}
                </span>
                {environment.recipe === undefined || sshRunOf(environment) !== undefined ? (
                  <button
                    type="button"
                    aria-label={`Server command of ${environment.env}`}
                    title={
                      sshRunOf(environment) === undefined
                        ? "Deploy this environment by a command on a server"
                        : "Change the server command this environment deploys with"
                    }
                    onClick={() => setCommanding(environment.env)}
                    className="grid size-6 cursor-pointer place-items-center rounded-xs text-fg-faint hover:bg-raised hover:text-fg"
                  >
                    <Terminal aria-hidden="true" className="size-3.5" />
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  aria-label={`Remove ${environment.env}`}
                  title="Remove this environment: majhi stops deploying there"
                  onClick={() => setRemoving(environment.env)}
                  className="grid size-6 cursor-pointer place-items-center rounded-xs text-fg-faint hover:bg-raised hover:text-fg"
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </div>
              {expanded && (
                <ul aria-label={`Deploys to ${environment.env}`} className="mb-2 ml-6 flex flex-col gap-1">
                  {earlier.map((record) => {
                    const line = reachedLook(record, now);
                    return (
                      <li key={record.id} className="flex min-w-0 items-center gap-2 text-xs text-fg-soft">
                        <Dot tone={line.tone} size={6} />
                        <span className="font-mono">{line.text}</span>
                        {record.task !== undefined && <TaskLink id={record.task} />}
                        {record.reason !== undefined && (
                          <span className="min-w-0 truncate text-fg-faint" title={record.reason}>
                            {record.reason}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {removedLine(removed)}
      {commandDialog(environments)}
      {removing !== undefined && (
        <ConfirmDialog
          title={`Remove ${removing}?`}
          body={`majhi stops deploying ${project.id} to ${removing}: no plan includes it, and it is not added again from the CI files. Its past deploys stay in the history. It is listed under Removed, with Add back for when the server returns.`}
          confirmLabel="Remove"
          busy={remove.isPending}
          error={remove.error ? remove.error.message : undefined}
          onConfirm={() =>
            remove.mutate(
              { project: project.id, environments: environments.filter((e) => e.env !== removing) },
              {
                onSuccess: () => {
                  setRemoving(undefined);
                  toast(`Removed ${removing}`);
                },
              },
            )
          }
          onCancel={() => {
            remove.reset();
            setRemoving(undefined);
          }}
        />
      )}
    </DetailSection>
  );
}
