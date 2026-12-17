import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowSecond } from "../../hooks/useNowSecond";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useAgentLendCommands } from "./AgentLendCommands";
import {
  commandFailureMessage,
  formatCountdown,
  remainingMsUntil,
} from "./AgentLendSettingsDetail.logic";

interface ShownInvite {
  readonly invite: string;
  readonly expiresAt: string | null;
}

/**
 * Makes a single-use invite and shows it once. The invite is a credential, so it lives only in
 * this dialog's state and is dropped when the dialog closes.
 */
export function AgentLendCreateInviteButton({
  environmentId,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { createInvite } = useAgentLendCommands();
  const [open, setOpen] = useState(false);
  const [invite, setInvite] = useState<ShownInvite | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const generate = async () => {
    const seq = ++requestSeq.current;
    setInvite(null);
    setFailure(null);
    const result = await createInvite({ environmentId, input: {} });
    // A late answer for a dialog the user closed or regenerated is dropped unseen.
    if (seq !== requestSeq.current) return;
    if (result._tag === "Success") {
      setInvite({ invite: result.value.invite, expiresAt: result.value.expiresAt });
      return;
    }
    setFailure(commandFailureMessage(result, gt`The invite could not be created.`));
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      requestSeq.current++;
      setInvite(null);
      setFailure(null);
    }
  };

  return (
    <>
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          void generate();
        }}
      >
        <T>Create invite</T>
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Invite a friend</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Send this invite to one friend. They paste it under Join friend in their own
                Agent-Lend settings. It works once and is not saved anywhere.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-2">
              {invite !== null ? (
                <>
                  <Textarea
                    readOnly
                    value={invite.invite}
                    aria-label={gt`Invite`}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <InviteExpiry expiresAt={invite.expiresAt} />
                </>
              ) : failure !== null ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {failure}
                </p>
              ) : (
                <p className="text-sm text-muted-foreground" aria-live="polite">
                  <T>Creating invite…</T>
                </p>
              )}
            </div>
          </DialogPanel>
          <DialogFooter variant="bare">
            {failure !== null ? (
              <Button variant="outline" onClick={() => void generate()}>
                <T>Try again</T>
              </Button>
            ) : null}
            {invite !== null ? <CopyInviteButton value={invite.invite} /> : null}
            <Button variant="outline" onClick={() => handleOpenChange(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function CopyInviteButton({ value }: { readonly value: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy the invite` }),
  });
  return (
    <Button onClick={() => copyToClipboard(value, undefined)}>
      {isCopied ? <T>Copied</T> : <T>Copy invite</T>}
    </Button>
  );
}

function InviteExpiry({ expiresAt }: { readonly expiresAt: string | null }) {
  const nowMs = useNowSecond();
  const remaining = remainingMsUntil(expiresAt, nowMs);
  if (remaining === null) return null;
  if (remaining <= 0) {
    return (
      <p className="text-xs text-destructive-foreground">
        <T>This invite has expired. Close and create a new one.</T>
      </p>
    );
  }
  const countdown = formatCountdown(remaining);
  return (
    <p className="text-xs text-muted-foreground" aria-live="off">
      <T>
        Expires in <Var>{countdown}</Var>
      </T>
    </p>
  );
}

/** Pairs with a friend from the invite they sent. */
export function AgentLendJoinPeerButton({
  environmentId,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { joinPeer } = useAgentLendCommands();
  const [open, setOpen] = useState(false);
  const [invite, setInvite] = useState("");
  const [name, setName] = useState("");
  const [joining, setJoining] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setInvite("");
      setName("");
      setFailure(null);
    }
  };

  const join = async () => {
    const trimmedInvite = invite.trim();
    if (trimmedInvite.length === 0) return;
    const trimmedName = name.trim();
    setJoining(true);
    setFailure(null);
    const result = await joinPeer({
      environmentId,
      input:
        trimmedName.length > 0
          ? { invite: trimmedInvite, name: trimmedName }
          : { invite: trimmedInvite },
    });
    setJoining(false);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Paired with your friend` });
      handleOpenChange(false);
      return;
    }
    setFailure(commandFailureMessage(result, gt`The invite was not accepted.`));
  };

  return (
    <>
      <Button size="xs" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>
        <T>Join friend</T>
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Join a friend</T>
            </DialogTitle>
            <DialogDescription>
              <T>Paste the invite your friend created in their Agent-Lend settings.</T>
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void join();
            }}
          >
            <DialogPanel>
              <div className="space-y-3">
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">
                    <T>Invite</T>
                  </span>
                  <Textarea
                    value={invite}
                    autoFocus
                    spellCheck={false}
                    autoComplete="off"
                    disabled={joining}
                    onChange={(event) => setInvite(event.currentTarget.value)}
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">
                    <T>Nickname (optional)</T>
                  </span>
                  <Input
                    size="sm"
                    value={name}
                    disabled={joining}
                    placeholder={gt`What to call this friend`}
                    onChange={(event) => setName(event.currentTarget.value)}
                  />
                </label>
                {failure !== null ? (
                  <p role="alert" className="text-sm text-destructive-foreground">
                    {failure}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                disabled={joining || invite.trim().length === 0}
                aria-busy={joining}
              >
                <T>Join</T>
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
