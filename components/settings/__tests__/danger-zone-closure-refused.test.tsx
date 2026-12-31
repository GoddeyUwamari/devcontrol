import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DangerZoneTab } from "../danger-zone-tab";
import { organizationsService, type Organization } from "@/lib/services/organizations.service";

const { toast, push, refreshOrganizations, switchOrganization } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  push: vi.fn(),
  refreshOrganizations: vi.fn(),
  switchOrganization: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/contexts/auth-context", () => ({
  useAuth: () => ({ refreshOrganizations, switchOrganization, organizations: [] }),
}));

const organization = { id: "org-1", name: "Acme" } as Organization;
// The body the server sends (backend workspace-closure.middleware.ts).
const REFUSAL =
  "Closing a workspace in the app is temporarily unavailable. Nothing was changed. To close your workspace, contact support at support@getdevcontrol.com.";

describe("Danger Zone while closing a workspace is refused (FD-18)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows the server's refusal and support address, and never says it was deleted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(organizationsService, "delete").mockRejectedValue({
      response: { status: 409, data: { success: false, code: "WORKSPACE_CLOSURE_UNAVAILABLE", error: REFUSAL } },
    });
    render(<DangerZoneTab organization={organization} />);

    fireEvent.click(screen.getByRole("button", { name: /^Delete this/ }));
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: "Acme" } });
    fireEvent.click(screen.getByRole("button", { name: /^Delete (Organization|Workspace)$/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Delete failed", { description: REFUSAL }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(refreshOrganizations).not.toHaveBeenCalled();
    expect(switchOrganization).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });
});
