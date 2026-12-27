"use client";

import { useState } from "react";
import { pb } from "@/lib/pb";
import { useAuth } from "@/lib/auth";
import { errorMessage } from "@/lib/data";
import { useI18n } from "@/lib/i18n-provider";
import { Button, ErrorNote, Input, Label } from "@/components/ui";

// Shown instead of the app while someone still has the password an administrator chose for them.
export function ChangePassword() {
  const { user, login, logout } = useAuth();
  const { t } = useI18n();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!user) return;
    setBusy(true);
    setError("");
    try {
      await pb.collection("users").update(user.id, { oldPassword: current, password: next, passwordConfirm: next });
      // Changing a password ends every session, this one included.
      await login(user.email, next);
    } catch (err) {
      const fields = (err as { response?: { data?: Record<string, { message?: string }> } }).response?.data || {};
      setError(fields.oldPassword ? t("auth.wrongPassword") : fields.password?.message || errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-5 py-12">
      <form onSubmit={save} className="panel-raised w-full max-w-[400px] space-y-4 p-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("auth.changeTitle")}</h1>
          <p className="mt-1 text-sm text-muted">{t("auth.changeHint")}</p>
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div>
          <Label htmlFor="current-password">{t("auth.currentPassword")}</Label>
          <Input id="current-password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
        </div>
        <div>
          <Label htmlFor="new-password">{t("auth.newPassword")}</Label>
          <Input id="new-password" type="password" autoComplete="new-password" minLength={10} value={next} onChange={(e) => setNext(e.target.value)} required />
          <p className="mt-1 text-[11px] text-muted">{t("auth.newPasswordHint")}</p>
        </div>
        <Button type="submit" className="w-full" size="lg" loading={busy}>{t("auth.savePassword")}</Button>
        <Button variant="ghost" className="w-full" onClick={logout}>{t("nav.signout")}</Button>
      </form>
    </main>
  );
}
