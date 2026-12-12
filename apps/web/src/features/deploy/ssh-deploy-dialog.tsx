import type { DeployEnvironment, DeployRecipe, ProjectView } from "@majhi/shared";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, Textarea } from "@/components/ui/select";
import { useToast } from "@/components/ui/toast";
import { useConnections } from "@/lib/connection-queries";
import { useSetEnvironments } from "@/lib/deploy-queries";

/** Where an environment deployed by the owner's own command says it came from, instead of a CI file. */
export const OWN_COMMAND = "Deploys settings";

/** The ssh command an environment deploys with, when the owner wrote one here. */
export function sshRunOf(env: DeployEnvironment): { connection: string; command: string } | undefined {
  const run = env.recipe?.deploy[0];
  return env.recipe?.from.file === OWN_COMMAND && run?.kind === "ssh"
    ? { connection: run.connection, command: run.command }
    : undefined;
}

/**
 * Deploy by a command on a server: the owner picks one of the workspace's SSH connections and writes the command.
 * `{commit}` in it is the commit being deployed, so going back runs it again with the earlier one. Opened for an
 * environment that has no CI recipe, or with no environment to add a new one.
 */
export function SshDeployDialog({
  project,
  environments,
  env,
  onClose,
}: {
  project: ProjectView;
  environments: readonly DeployEnvironment[];
  /** Undefined: a new environment. */
  env: DeployEnvironment | undefined;
  onClose: () => void;
}) {
  const current = env === undefined ? undefined : sshRunOf(env);
  const hosts = (useConnections().data ?? []).filter((c) => c.org === project.org && c.type === "ssh");
  const [name, setName] = useState(env?.env ?? "");
  const [connection, setConnection] = useState(current?.connection ?? hosts[0]?.id ?? "");
  const [command, setCommand] = useState(current?.command ?? "");
  const save = useSetEnvironments();
  const toast = useToast();
  const chosen = connection !== "" ? connection : (hosts[0]?.id ?? "");
  const taken = env === undefined && environments.some((e) => e.env === name.trim());
  const ready = name.trim() !== "" && chosen !== "" && command.trim() !== "" && !taken;

  const submit = () => {
    const recipe: DeployRecipe = {
      from: { file: OWN_COMMAND },
      deploy: [{ kind: "ssh", connection: chosen, command: command.trim() }],
      asks: [],
      answers: {},
    } as DeployRecipe;
    const next =
      env === undefined
        ? [...environments, { env: name.trim(), tier: "production" as const, recipe }]
        : environments.map((e) => (e.env === env.env ? { ...e, recipe } : e));
    save.mutate(
      { project: project.id, environments: next },
      {
        onSuccess: () => {
          toast(env === undefined ? `Added ${name.trim()}` : `Saved how ${env.env} deploys`);
          onClose();
        },
      },
    );
  };

  return (
    <ConfirmDialog
      title={env === undefined ? `Deploy ${project.id} by a server command` : `How ${env.env} deploys`}
      confirmLabel="Save"
      busy={save.isPending}
      confirmDisabled={!ready}
      error={
        save.error ? save.error.message : taken ? `${name.trim()} is already an environment.` : undefined
      }
      onConfirm={submit}
      onCancel={onClose}
      body={
        <div className="flex flex-col gap-3">
          {env === undefined && (
            <Field
              label="Environment name"
              hint="Lowercase letters, digits and dashes, like production or acme."
            >
              {(props) => (
                <Input
                  {...props}
                  value={name}
                  onChange={(e) => setName(e.target.value.toLowerCase())}
                  placeholder="production"
                />
              )}
            </Field>
          )}
          {hosts.length === 0 ? (
            <p className="m-0 text-sm text-amber text-pretty">
              This workspace has no SSH connection. Add the server under Connections first.
            </p>
          ) : (
            <Field label="Server">
              {(props) => (
                <Select {...props} value={chosen} onChange={(e) => setConnection(e.target.value)}>
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <Field
            label="Command"
            hint="Runs on the server as written. {commit} is the commit being deployed; a rollback runs it again with the earlier one."
          >
            {(props) => (
              <Textarea
                {...props}
                rows={4}
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="cd ~/app && git fetch && git checkout {commit} && docker compose up -d --build"
              />
            )}
          </Field>
        </div>
      }
    />
  );
}
