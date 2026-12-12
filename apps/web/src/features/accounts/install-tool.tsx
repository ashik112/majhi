import { TOOL_INSTALL, type ToolId, toolNotInstalled } from "@majhi/shared";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Opens the maker's install page for an agent CLI this computer lacks. */
export function InstallToolButton({ tool, variant }: { tool: ToolId; variant?: "primary" | "secondary" }) {
  return (
    <Button asChild variant={variant ?? "secondary"}>
      <a href={TOOL_INSTALL[tool].url} target="_blank" rel="noopener noreferrer">
        Install {TOOL_INSTALL[tool].name}
        <ExternalLink aria-hidden />
      </a>
    </Button>
  );
}

/** The CLI is not installed: what to do, and the button that does it. */
export function ToolMissing({ tool }: { tool: ToolId }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-2">
      <p className="text-base text-fg-soft text-pretty">{toolNotInstalled(tool)}</p>
      <InstallToolButton tool={tool} variant="primary" />
    </div>
  );
}
