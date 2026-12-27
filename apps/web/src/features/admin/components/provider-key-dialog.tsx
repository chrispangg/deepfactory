"use client";

import { Loader2, ShieldCheck } from "lucide-react";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ProviderId } from "@/types/api";

/** The write-only helper line every key form shows. */
export const PROVIDER_KEY_HELPER =
  "The key is stored encrypted on the server. It is never shown again after you save.";

interface ProviderKeyFieldProps {
  /** e.g. "DeepSeek" — used for the field's accessible name. */
  providerLabel: string;
  value: string;
  onChange: (value: string) => void;
  /** Message shown under the input (server validation, or a failed save). Never echoes the value. */
  error?: string | null;
  disabled?: boolean;
  autoFocus?: boolean;
  helper?: string;
  /** Type the key's placeholder, e.g. the env var name. */
  placeholder?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}

/**
 * The password-style input for a provider API key, shared by the providers page's dialog and the
 * onboarding wizard. It is write-only: the saved value is never prefilled or shown again.
 */
export function ProviderKeyField({
  providerLabel,
  value,
  onChange,
  error,
  disabled,
  autoFocus,
  helper = PROVIDER_KEY_HELPER,
  placeholder = "Paste the API key",
  inputRef,
}: ProviderKeyFieldProps) {
  const inputId = useId();
  const errorId = useId();
  return (
    <div className="space-y-1.5">
      <label
        htmlFor={inputId}
        className="block font-mono text-[11px] tracking-wider text-muted-foreground uppercase"
      >
        {providerLabel} API key
      </label>
      <Input
        ref={inputRef}
        id={inputId}
        name="provider-key"
        type="password"
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 font-mono text-xs"
      />
      {error ? (
        <p id={errorId} role="alert" className="font-mono text-xs break-words text-status-fail">
          {error}
        </p>
      ) : (
        <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-signal-text" aria-hidden />
          <span>{helper}</span>
        </p>
      )}
    </div>
  );
}

export interface ProviderKeyDialogProps {
  /** The provider whose key is being added or replaced. Null closes the dialog. */
  provider: { id: ProviderId; label: string; envVar?: string } | null;
  mode: "add" | "replace";
  /** Saves the key. Reject with an Error to show its message under the input and keep the dialog open. */
  onSave: (value: string) => Promise<void>;
  onClose: () => void;
}

/**
 * Add or replace a provider API key. The input lives in this component's state only, is cleared on
 * save and on close, and the parent drops the dialog (unmounting the input) once the save succeeds.
 */
export function ProviderKeyDialog({ provider, mode, onSave, onClose }: ProviderKeyDialogProps) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const open = provider !== null;

  // A closed dialog must never keep a typed key in memory.
  useEffect(() => {
    if (!open) {
      setValue("");
      setError(null);
      setSaving(false);
    }
  }, [open]);

  // Focus the field once Radix has moved focus into the dialog.
  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  const label = provider?.label ?? "";
  const canSave = value.trim().length > 0 && !saving;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(value);
      setValue("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the key.");
      inputRef.current?.focus();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent data-slot="provider-key-dialog" showCloseButton={!saving}>
        <form onSubmit={(e) => void handleSubmit(e)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>
              {mode === "replace" ? `Replace ${label} key` : `Add ${label} key`}
            </DialogTitle>
            <DialogDescription>
              {mode === "replace"
                ? "Saving replaces the current key and resets its test status."
                : PROVIDER_KEY_HELPER}
            </DialogDescription>
          </DialogHeader>

          <ProviderKeyField
            providerLabel={label}
            value={value}
            onChange={setValue}
            error={error}
            disabled={saving}
            inputRef={inputRef}
            placeholder={provider?.envVar ? `${provider.envVar} value` : undefined}
          />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={onClose}
              className="h-8 px-3 text-xs"
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSave} className="h-8 px-3 text-xs font-semibold">
              {saving ? (
                <>
                  <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                  Saving...
                </>
              ) : (
                "Save key"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
