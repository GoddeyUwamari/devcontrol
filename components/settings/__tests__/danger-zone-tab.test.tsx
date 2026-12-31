/**
 * FD-4: what the owner reads before and after deleting a workspace. A delete is
 * soft, so nothing here may say the data is erased or gone. The texts are the
 * founder-approved ones, matched exactly.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { DangerZoneTab } from "../danger-zone-tab";
import { organizationsService } from "@/lib/services/organizations.service";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/contexts/auth-context", () => ({
  useAuth: () => ({ refreshOrganizations: vi.fn(), switchOrganization: vi.fn(), organizations: [] }),
}));

const EFFECT =
  "This deletes Example Co for everyone in it. DevControl disconnects from its AWS account and scans stop. You can't undo this yourself.";
const KEPT =
  "The workspace's data, including billing and audit records, is not erased. This does not cancel a paid plan. To stop billing, cancel your plan first in Billing.";
const UNTRUE = /permanent|cannot be undone|going back|all its data|will be lost|irreversible/i;
const paragraphs = (root: HTMLElement) => [...root.querySelectorAll("p")].map((p) => p.textContent?.replace(/\s+/g, " ").trim());

beforeEach(() => {
  vi.clearAllMocks();
  render(<DangerZoneTab organization={{ id: "org-1", name: "Example Co" } as never} />);
});

function openDialog() {
  fireEvent.click(screen.getByRole("button", { name: "Delete this workspace" }));
  return screen.getByRole("alertdialog");
}

describe("delete copy", () => {
  it("the card says what a delete does, and keeps the owner-only note", () => {
    expect(paragraphs(document.body)).toContain(EFFECT);
    expect(document.body.textContent).toContain("You must be the organization owner to delete it.");
    expect(document.body.textContent).not.toMatch(UNTRUE);
  });

  it("the dialog has exactly the approved title and paragraphs", () => {
    const dialog = openDialog();
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete this workspace?");
    expect(paragraphs(dialog)).toEqual([EFFECT, KEPT]);
    expect(dialog.textContent).not.toMatch(UNTRUE);
  });

  it("deletes only once the name is typed, then says what happened", async () => {
    const remove = vi.spyOn(organizationsService, "delete").mockResolvedValue(undefined as never);
    const dialog = openDialog();
    const confirm = within(dialog).getByRole("button", { name: "Delete Workspace" });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Example" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Example Co" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(remove).toHaveBeenCalledWith("org-1"));
    expect(toast.success).toHaveBeenCalledWith("Workspace deleted", {
      description: "Nobody can open it anymore, and its AWS scans have stopped.",
    });
  });

  it("shows the server's text when the workspace is busy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const busy = "This workspace is busy right now. Nothing was changed. Please try again in a minute.";
    vi.spyOn(organizationsService, "delete").mockRejectedValue({ response: { status: 503, data: { code: "WORKSPACE_BUSY", error: busy } } });
    const dialog = openDialog();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Example Co" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Workspace" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Delete failed", { description: busy }));
  });
});
