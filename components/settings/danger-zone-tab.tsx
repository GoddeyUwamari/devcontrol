"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import type { Organization } from "@/lib/services/organizations.service";
import { organizationsService } from "@/lib/services/organizations.service";
import { useAuth } from "@/lib/contexts/auth-context";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { logError } from "@/lib/safe-log";

interface DangerZoneTabProps {
  organization: Organization;
}

/**
 * What deleting does (FD-4, approved copy). A delete is soft: data is kept, so
 * never say it is erased or permanent. Shown on the card and in the dialog.
 */
function DeleteEffect({ name }: { name: string }) {
  return (
    <>
      This deletes <strong className="text-foreground">{name}</strong> for
      everyone in it. DevControl disconnects from its AWS account and scans
      stop. You can&apos;t undo this yourself.
    </>
  );
}

export function DangerZoneTab({ organization }: DangerZoneTabProps) {
  const router = useRouter();
  const { refreshOrganizations, switchOrganization, organizations } = useAuth();
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [isDeleting, setIsDeleting] = useState(false);

  const isConfirmValid = confirmText === organization.name;

  const handleDeleteOrganization = async () => {
    if (!isConfirmValid) {
      toast.error("Please type the workspace name correctly");
      return;
    }

    setIsDeleting(true);
    try {
      await organizationsService.delete(organization.id);

      toast.success("Workspace deleted", {
        description: "Nobody can open it anymore, and its AWS scans have stopped.",
      });

      // Refresh organizations list
      await refreshOrganizations();

      // Switch to another organization if available
      const remainingOrgs = organizations.filter((o) => o.id !== organization.id);
      if (remainingOrgs.length > 0) {
        await switchOrganization(remainingOrgs[0].id);
        router.push("/dashboard");
      } else {
        // No organizations left, redirect to create org or dashboard
        router.push("/dashboard");
      }

      setShowDeleteDialog(false);
      setConfirmText("");
    } catch (error: any) {
      logError("Failed to delete organization", error);
      const message =
        error.response?.data?.error ||
        error.response?.data?.message ||
        "Failed to delete workspace";
      toast.error("Delete failed", {
        description: message,
      });
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <>
      <Card className="border-destructive">
        <CardHeader>
          <CardTitle className="text-destructive">Danger Zone</CardTitle>
          <CardDescription>
            Delete this workspace
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Delete Workspace Section */}
          <div className="rounded-lg border border-destructive/50 p-6 space-y-4">
            <div>
              <h3 className="text-lg font-semibold text-destructive mb-2">
                Delete Workspace
              </h3>
              <p className="text-sm text-muted-foreground">
                <DeleteEffect name={organization.name} />
              </p>
            </div>

            <div className="pt-4 border-t border-destructive/20">
              <Button
                variant="destructive"
                onClick={() => setShowDeleteDialog(true)}
                className="w-full sm:w-auto"
              >
                <Trash2 className="mr-2 h-4 w-4" />
                Delete this workspace
              </Button>
            </div>
          </div>

          {/* Additional Info */}
          <div className="text-sm text-muted-foreground space-y-2">
            <p>
              <strong>Note:</strong> You must be the organization owner to delete
              it.
            </p>
            <p>
              If you want to temporarily disable access, consider removing team
              members instead.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-destructive">
              Delete this workspace?
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-4">
                <p>
                  <DeleteEffect name={organization.name} />
                </p>
                <p>
                  The workspace&apos;s data, including billing and audit records,
                  is not erased. This does not cancel a paid plan. To stop
                  billing, cancel your plan first in Billing.
                </p>

                <div className="space-y-2">
                  <Label htmlFor="confirm">
                    Type <strong>{organization.name}</strong> to confirm
                  </Label>
                  <Input
                    id="confirm"
                    value={confirmText}
                    onChange={(e) => setConfirmText(e.target.value)}
                    placeholder={organization.name}
                    disabled={isDeleting}
                    className={
                      confirmText && !isConfirmValid
                        ? "border-destructive"
                        : ""
                    }
                  />
                  {confirmText && !isConfirmValid && (
                    <p className="text-sm text-destructive">
                      Workspace name doesn&apos;t match
                    </p>
                  )}
                </div>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={isDeleting}
              onClick={() => setConfirmText("")}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteOrganization}
              disabled={!isConfirmValid || isDeleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeleting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting...
                </>
              ) : (
                <>
                  <Trash2 className="mr-2 h-4 w-4" />
                  Delete Workspace
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
