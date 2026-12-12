import { REMARK_PLUGINS } from "@majhi/shared/markdown";
import { useRouter } from "@tanstack/react-router";
import { type ReactNode, useMemo } from "react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import { AgentRef } from "@/features/agent-drawer/agent-ref";
import { TaskRef } from "@/features/task-drawer/task-ref";
import { useAgentIndex } from "@/lib/agent-index";
import { cn } from "@/lib/cn";
import { useTaskIds } from "@/lib/task-queries";
import { CITE_PROP, remarkCites } from "./cite-refs";
import { CopyButton } from "./copy-button";
import { useHighlight } from "./highlight";
import { classifyTarget, presentFileLink, remarkAppLinks, safeHref } from "./links";
import { TaskFileLink, type TaskFiles, TaskFileView } from "./media";
import { AGENT_REF_PROP, remarkTaskRefs, TASK_REF_PROP } from "./task-refs";

/** `inline` is a wiki page's own text: body size, soft color, code spans as small chips. */
export type MarkdownSize = "chat" | "document" | "inline";

/** Numbered citations of a wiki page: the numbers that count, and what each one shows. */
export interface Cites {
  known: ReadonlySet<number>;
  render: (n: number) => ReactNode;
}

interface Scope {
  task: TaskFiles | undefined;
  baseDir: string;
  cites: Cites | undefined;
}

// biome-ignore lint/suspicious/noExplicitAny: hast nodes are walked structurally and only a few fields are read
type Hast = any;

/** All text under a hast node, for the copy button and for a link's label. */
function textOf(node: Hast): string {
  if (node === undefined || node === null) return "";
  if (node.type === "text") return String(node.value);
  return Array.isArray(node.children) ? node.children.map(textOf).join("") : "";
}

const isBlank = (node: Hast) => node.type === "text" && String(node.value).trim() === "";

/** True when a paragraph holds one link and nothing else, so it stands on its own line. */
function aloneLink(node: Hast): Hast | undefined {
  const kids = (node?.children ?? []).filter((n: Hast) => !isBlank(n));
  const only = kids.length === 1 ? kids[0] : undefined;
  return only?.type === "element" && only.tagName === "a" ? only : undefined;
}

function languageOf(pre: Hast): string {
  const code = (pre?.children ?? []).find((n: Hast) => n.type === "element" && n.tagName === "code");
  const classes: unknown = code?.properties?.className;
  const found = Array.isArray(classes)
    ? classes.map(String).find((c) => c.startsWith("language-"))
    : undefined;
  return found?.slice("language-".length) ?? "";
}

function CodeBlock({ node, children }: { node: Hast; children?: ReactNode }) {
  const lang = languageOf(node);
  const source = textOf(node).replace(/\n$/, "");
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="font-mono">{lang || "text"}</span>
        <CopyButton text={source} label={`Copy ${lang || "code"}`} />
      </div>
      <pre>{children}</pre>
    </div>
  );
}

/** Code up to this long never breaks across lines. */
const SHORT_CODE = 40;

/** A span of code: short ones stay whole, long ones may wrap only at spaces and after a slash. */
function InlineCode({ text }: { text: string }) {
  if (text.length <= SHORT_CODE) return <code className="md-ic-short">{text}</code>;
  const parts = text.split("/");
  return (
    <code className="md-ic-long">
      {parts.map((part, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one span keep their order
        <span key={i}>
          {part}
          {i < parts.length - 1 && (
            <>
              /<wbr />
            </>
          )}
        </span>
      ))}
    </code>
  );
}

/** A link to a page of majhi: it opens here, in the app, not in a browser tab. */
function AppPageLink({ href, children }: { href: string; children: ReactNode }) {
  const router = useRouter();
  return (
    <a
      href={href}
      className="md-link"
      onClick={(e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        router.history.push(href);
      }}
    >
      {children}
    </a>
  );
}

function buildComponents({ task, baseDir, cites }: Scope): Components {
  return {
    a({ href, children }) {
      const target =
        href === undefined ? { type: "none" as const } : classifyTarget(href, task?.folder, baseDir);
      if (target.type === "web") {
        return (
          <a href={target.href} target="_blank" rel="noopener noreferrer" className="md-link">
            {children}
          </a>
        );
      }
      if (target.type === "app") return <AppPageLink href={target.href}>{children}</AppPageLink>;
      if (target.type === "file" && task !== undefined) {
        return (
          <TaskFileLink
            path={target.path}
            kind={target.kind}
            label={children}
            taskId={target.task}
            project={target.task === undefined ? task.project : undefined}
          />
        );
      }
      return <>{children}</>;
    },
    p({ node, children }) {
      const link = aloneLink(node);
      const href = link?.properties?.href;
      if (link !== undefined && typeof href === "string" && task !== undefined) {
        const target = classifyTarget(href, task.folder, baseDir);
        if (target.type === "file") {
          const name = textOf(link).trim() || target.path;
          const shown = presentFileLink(target.kind, true);
          return (
            <div className="md-own-line">
              {shown === "player" ? (
                <TaskFileView
                  taskId={target.task ?? task.id}
                  taskPath={target.path}
                  name={name}
                  onLoad={task.onLoad}
                />
              ) : (
                <TaskFileLink
                  path={target.path}
                  kind={target.kind}
                  label={name}
                  card
                  taskId={target.task}
                  project={target.task === undefined ? task.project : undefined}
                />
              )}
            </div>
          );
        }
      }
      return <p>{children}</p>;
    },
    img({ src, alt }) {
      const target =
        typeof src === "string" ? classifyTarget(src, task?.folder, baseDir) : { type: "none" as const };
      const name = alt ?? "";
      if (target.type === "web") {
        // Web images are not loaded into the room; they are a link the owner opens on purpose.
        return (
          <a href={target.href} target="_blank" rel="noopener noreferrer" className="md-link">
            {name || target.href}
          </a>
        );
      }
      if (target.type === "file" && task !== undefined) {
        if (target.kind === "image" || target.kind === "video" || target.kind === "audio") {
          return (
            <TaskFileView
              taskId={target.task ?? task.id}
              taskPath={target.path}
              name={name || target.path}
              onLoad={task.onLoad}
            />
          );
        }
        return (
          <TaskFileLink
            path={target.path}
            kind={target.kind}
            label={name || target.path}
            taskId={target.task}
            project={target.task === undefined ? task.project : undefined}
          />
        );
      }
      return <>{name}</>;
    },
    span({ node, children, ...rest }) {
      const cite = node?.properties?.[CITE_PROP];
      if (typeof cite === "string" && cites !== undefined) return <>{cites.render(Number(cite))}</>;
      const id = node?.properties?.[TASK_REF_PROP];
      if (typeof id === "string") return <TaskRef id={id}>{children}</TaskRef>;
      const agent = node?.properties?.[AGENT_REF_PROP];
      if (typeof agent === "string") return <AgentRef id={agent} />;
      return <span {...rest}>{children}</span>;
    },
    pre({ node, children }) {
      return <CodeBlock node={node}>{children}</CodeBlock>;
    },
    code({ className, children, ...rest }) {
      const text = typeof children === "string" ? children : undefined;
      // A block's code has a language or a line end; a span of code is one line.
      if (className !== undefined || text === undefined || text.includes("\n")) {
        return (
          <code className={className} {...rest}>
            {children}
          </code>
        );
      }
      return <InlineCode text={text} />;
    },
    table({ children }) {
      return (
        <div className="md-table">
          <table>{children}</table>
        </div>
      );
    },
  };
}

/** react-markdown's own url filter is replaced by the room's: web, mail and task paths only. */
const urlTransform = (url: string) => safeHref(url) ?? "";

/**
 * Agent text as React elements. No raw HTML, never innerHTML. Only http(s) and mail links and paths
 * in the task folder become links; a link to a task file opens in the in-app viewer. Ids of known
 * tasks open the task drawer.
 */
export function Markdown({
  text,
  task,
  baseDir = "",
  size = "chat",
  cites,
}: {
  text: string;
  task?: TaskFiles | undefined;
  /** Folder of the document being shown, relative to the task folder, for relative links. */
  baseDir?: string;
  size?: MarkdownSize;
  /** A wiki page's `[n]` citations. */
  cites?: Cites | undefined;
}) {
  const highlight = useHighlight();
  const components = useMemo(() => buildComponents({ task, baseDir, cites }), [task, baseDir, cites]);
  const known = useTaskIds();
  const index = useAgentIndex();
  const agents = useMemo(() => new Set(index.keys()), [index]);
  const remarkPlugins = useMemo<Options["remarkPlugins"]>(
    () => [
      ...REMARK_PLUGINS,
      remarkAppLinks,
      [remarkTaskRefs, { known, agents }],
      ...(cites === undefined ? [] : [[remarkCites, { known: cites.known }] as [typeof remarkCites, object]]),
    ],
    [known, agents, cites],
  );
  return (
    <div className={cn("md", size === "document" && "md-doc", size === "inline" && "md-inline")}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={highlight ?? []}
        components={components}
        urlTransform={urlTransform}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
