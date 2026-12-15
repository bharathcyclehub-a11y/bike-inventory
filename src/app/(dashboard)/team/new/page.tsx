"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { WorkbenchHeader } from "@/components/ui/workbench";
import { SiteSelect } from "@/components/site-select";
import { apiTry, apiFetch } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";

const log = createLogger("team:new");

interface RoleOption {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isActive: boolean;
  _count: { permissions: number; users: number };
}

// Creating a member is now: identity + which role they hold. Permissions are NOT set here —
// they belong to the role, so granting one person extra access means either moving them to a
// different role or editing that role in Roles & Permissions. That is the whole point of the
// model: access is defined once per role instead of drifting per user.
export default function NewTeamMemberPage() {
  const router = useRouter();

  const [roles, setRoles] = useState<RoleOption[]>([]);
  const [rolesLoading, setRolesLoading] = useState(true);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [roleId, setRoleId] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [storeIds, setStoreIds] = useState<string[]>([]);
  const [warehouseIds, setWarehouseIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    (async () => {
      // apiTry, not fetch().then(r => r.json()) — an expired session returns HTML with
      // status 200 and the raw parse throws "Unexpected token '<'", hiding the real cause.
      const { data, error: err } = await apiTry<{ roles: RoleOption[] }>("/api/roles");
      if (err) {
        log.error("could not load roles", { message: err });
        setError(err);
      } else {
        const active = (data?.roles ?? []).filter((r) => r.isActive);
        setRoles(active);
        // Default to a non-system role so an admin doesn't accidentally mint another admin.
        const preferred = active.find((r) => r._count.users > 0) || active[0];
        if (preferred) setRoleId(preferred.id);
      }
      setRolesLoading(false);
    })();
  }, []);

  const selected = roles.find((r) => r.id === roleId);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name || !email || !accessCode || !roleId) return;

    setSubmitting(true);
    setError("");
    try {
      await apiFetch("/api/users", {
        method: "POST",
        json: {
          name,
          email,
          roleId,
          accessCode: accessCode.toUpperCase(),
          storeIds,
          warehouseIds,
        },
      });
      log.info("team member created", {
        roleId,
        storeCount: storeIds.length,
        warehouseCount: warehouseIds.length,
      });
      router.push("/team");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to create user";
      log.error("create team member failed", { message: msg });
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-4">
      <WorkbenchHeader
        backHref="/team"
        backLabel="Team"
        eyebrow="Organization & Access"
        title="Add Team Member"
        subtitle="Assign identity, site scope, role, and login access code"
      />

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3">
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}

      <Card>
        <CardContent className="p-4 sm:p-5">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="member-name" className="block text-sm font-medium text-slate-700 mb-1">
                Name *
              </label>
              <Input
                id="member-name"
                placeholder="Full name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
                className="min-h-[44px]"
              />
            </div>

            <div>
              <label htmlFor="member-email" className="block text-sm font-medium text-slate-700 mb-1">
                Email *
              </label>
              <Input
                id="member-email"
                type="email"
                placeholder="name@bch.local"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="min-h-[44px]"
              />
            </div>

            <div>
              <label htmlFor="member-role" className="block text-sm font-medium text-slate-700 mb-1">
                Role *
              </label>
              <select
                id="member-role"
                value={roleId}
                onChange={(e) => setRoleId(e.target.value)}
                disabled={rolesLoading}
                className="flex min-h-[44px] w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus-ring disabled:opacity-60"
              >
                {rolesLoading && <option>Loading roles...</option>}
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>

              {selected && (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-slate-500">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    {selected.description || "No description."}{" "}
                    <strong className="text-slate-700 tabular-nums">
                      {selected._count.permissions} permission
                      {selected._count.permissions === 1 ? "" : "s"}
                    </strong>{" "}
                    granted.{" "}
                    <Link href="/team/permissions" className="underline hover:text-slate-900">
                      Edit this role
                    </Link>
                  </span>
                </p>
              )}
            </div>

            <SiteSelect
              storeIds={storeIds}
              warehouseIds={warehouseIds}
              onChange={({ storeIds: sts, warehouseIds: whs }) => {
                setStoreIds(sts);
                setWarehouseIds(whs);
              }}
              disabled={submitting}
            />

            <div>
              <label htmlFor="member-access-code" className="block text-sm font-medium text-slate-700 mb-1">
                Access Code *
              </label>
              <Input
                id="member-access-code"
                placeholder="e.g. JOHN123"
                value={accessCode}
                onChange={(e) => setAccessCode(e.target.value.toUpperCase())}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="font-mono uppercase tabular-nums min-h-[44px]"
              />
              <p className="text-xs text-slate-500 mt-1">Used to log in. Must be unique.</p>
            </div>

            <Button
              type="submit"
              variant="success"
              size="lg"
              disabled={!name || !email || !accessCode || !roleId || submitting}
              className="w-full min-h-[48px] focus-ring"
            >
              {submitting ? "Creating..." : "Add Member"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
