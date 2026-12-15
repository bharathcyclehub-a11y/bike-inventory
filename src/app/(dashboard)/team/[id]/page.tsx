"use client";

import { use, useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUp, ArrowDown, Save, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { SkeletonList } from "@/components/ui/skeleton";
import { WorkbenchHeader, KpiTile } from "@/components/ui/workbench";
import { usePermissions } from "@/lib/use-permissions";
import { usePermissionStore } from "@/stores/permissions";
import { SiteSelect } from "@/components/site-select";
import { apiTry, apiFetch } from "@/lib/api-client";
import { createLogger } from "@/lib/logger";
import { MAX_NAV_TABS } from "@/lib/nav-tabs";

const log = createLogger("team:detail");

interface GrantedModule {
  key: string;
  label: string;
  route: string | null;
}

interface UserDetail {
  id: string;
  name: string;
  email: string;
  roleId: string;
  role: { id: string; key: string; name: string } | null;
  accessCode?: string;
  stores: { id: string; code: string; name: string }[];
  warehouses: { id: string; code: string; name: string; storeId: string }[];
  navTabs?: string[];
  grantedModules?: GrantedModule[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  _count: { transactions: number; stockCounts: number };
}

interface RoleOption {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isActive: boolean;
  _count: { permissions: number; users: number };
}

export default function EditTeamMemberPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();

  const { canEdit, canDelete } = usePermissions();
  const currentUserId = usePermissionStore((s) => s.user?.id);
  const mayEdit = canEdit("team");

  const [user, setUser] = useState<UserDetail | null>(null);
  const [roles, setRoles] = useState<RoleOption[]>([]);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [roleId, setRoleId] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [navTabs, setNavTabs] = useState<string[]>([]);
  const [storeIds, setStoreIds] = useState<string[]>([]);
  const [warehouseIds, setWarehouseIds] = useState<string[]>([]);
  const [grantedModules, setGrantedModules] = useState<GrantedModule[]>([]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    (async () => {
      // apiTry, not fetch().then(r => r.json()) — an expired session returns HTML with status
      // 200, so res.ok does not catch it and the raw parse throws "Unexpected token '<'".
      // The previous version also swallowed the reason in a catch that set a generic string.
      const [u, rl] = await Promise.all([
        apiTry<UserDetail>(`/api/users/${id}`),
        apiTry<{ roles: RoleOption[] }>("/api/roles"),
      ]);

      if (u.error) {
        log.error("could not load member", { userId: id, message: u.error });
        setError(u.error);
      } else if (u.data) {
        const d = u.data;
        setUser(d);
        setName(d.name);
        setEmail(d.email);
        setRoleId(d.roleId);
        setAccessCode(d.accessCode || "");
        setIsActive(d.isActive);
        setNavTabs(Array.isArray(d.navTabs) ? d.navTabs : []);
        setGrantedModules(d.grantedModules || []);
        setStoreIds((d.stores ?? []).map((s) => s.id));
        setWarehouseIds((d.warehouses ?? []).map((w) => w.id));
      }

      if (rl.error) {
        log.error("could not load roles", { message: rl.error });
        setError((prev) => prev || rl.error!);
      } else {
        setRoles((rl.data?.roles ?? []).filter((r) => r.isActive));
      }

      setLoading(false);
    })();
  }, [id]);

  const selectedRole = roles.find((r) => r.id === roleId);

  async function handleSave() {
    if (!mayEdit) return;
    setSaving(true);
    setError("");
    setSuccess("");
    try {
      // storeIds/warehouseIds are sent explicitly, including as []. The API treats []
      // as "clear it" and an absent key as "leave alone", so omitting them would make an
      // assignment impossible to remove from this screen.
      await apiFetch(`/api/users/${id}`, {
        method: "PUT",
        json: { name, email, roleId, accessCode, isActive, navTabs, storeIds, warehouseIds },
      });

      log.info("member saved", {
        userId: id,
        roleId,
        storeCount: storeIds.length,
        warehouseCount: warehouseIds.length,
      });
      setSuccess("Saved. The change applies on their next request — no re-login needed.");

      // Their granted modules may have changed with the role, so refresh the picker source.
      const { data: fresh } = await apiTry<UserDetail>(`/api/users/${id}`);
      if (fresh) setGrantedModules(fresh.grantedModules || []);
      setTimeout(() => setSuccess(""), 4000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Failed to save";
      log.error("save member failed", { userId: id, message: msg });
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  // Nav-tab candidates are the modules this person's ROLE actually grants — so an admin cannot
  // pin a tab the user would be denied on arrival.
  const navCandidates = grantedModules.filter((m) => m.route && m.route !== "/");
  const moduleByRoute = (route: string) => navCandidates.find((m) => m.route === route);
  const availableNav = navCandidates.filter((m) => !navTabs.includes(m.route!));

  function addNavTab(route: string) {
    if (navTabs.includes(route) || navTabs.length >= MAX_NAV_TABS) return;
    setNavTabs([...navTabs, route]);
  }
  function removeNavTab(route: string) {
    setNavTabs(navTabs.filter((h) => h !== route));
  }
  function moveNavTab(index: number, dir: -1 | 1) {
    const j = index + dir;
    if (j < 0 || j >= navTabs.length) return;
    const next = [...navTabs];
    [next[index], next[j]] = [next[j], next[index]];
    setNavTabs(next);
  }

  if (loading) return <SkeletonList count={5} type="card" />;

  if (!user) {
    return (
      <div className="text-center py-12">
        <ShieldAlert className="h-12 w-12 text-slate-300 mx-auto mb-3" />
        <p className="text-sm text-slate-500">User not found</p>
        <Link href="/team" className="text-sm text-blue-600 mt-2 inline-block">
          Back to Team
        </Link>
      </div>
    );
  }

  return (
    <div className="max-w-2xl space-y-4">
      <WorkbenchHeader
        backHref="/team"
        backLabel="Team"
        eyebrow="Member Profile"
        title={user.name}
        subtitle={user.email}
        badge={
          <div className="flex items-center gap-1.5">
            <Badge variant="info">{user.role?.name || "No role"}</Badge>
            {!user.isActive && <Badge variant="danger">Inactive</Badge>}
          </div>
        }
      />

      <div className="grid grid-cols-2 gap-3">
        <KpiTile label="Transactions" value={user._count.transactions} tone="neutral" />
        <KpiTile label="Stock Audits" value={user._count.stockCounts} tone="neutral" />
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3">
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}
      {success && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-3">
          <p className="text-sm text-green-700">{success}</p>
        </div>
      )}

      {mayEdit ? (
        <Card>
          <CardContent className="p-4 sm:p-5 space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Name</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="min-h-[44px]"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Email</label>
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="min-h-[44px]"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Role</label>
              <select
                value={roleId}
                onChange={(e) => setRoleId(e.target.value)}
                className="flex min-h-[44px] w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              {selectedRole && (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-slate-500">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    {selectedRole.description || "No description."}{" "}
                    <strong className="text-slate-700 tabular-nums">
                      {selectedRole._count.permissions} permissions
                    </strong>
                    .{" "}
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
              disabled={!mayEdit || saving}
            />

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Access Code</label>
              <Input
                value={accessCode}
                onChange={(e) => setAccessCode(e.target.value.toUpperCase())}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="font-mono uppercase tabular-nums min-h-[44px]"
              />
            </div>

            <div className="flex items-center justify-between min-h-[44px] py-1">
              <span className="text-sm font-medium text-slate-700">Active</span>
              <button
                type="button"
                role="switch"
                aria-checked={isActive}
                aria-label="Toggle active status"
                onClick={() => setIsActive(!isActive)}
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-ring ${
                  isActive ? "bg-[#11633e]" : "bg-slate-300"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${
                    isActive ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </div>

            {/* Bottom navigation pinning */}
            <div className="border-t border-slate-200 pt-4">
              <p className="text-sm font-semibold text-slate-800 mb-1">Bottom Navigation</p>
              <p className="text-[11px] text-slate-500 mb-3">
                Pin up to {MAX_NAV_TABS} tabs (Home sits outside that count). Only modules
                this person&apos;s role grants are listed. Leaving it empty means this person gets
                no bottom navigation on their phone at all.
              </p>

              {/* Empty used to mean "auto-pick their highest-priority modules", so an admin who
                  leaves this alone still expects a bar. It now means no bar — and on a phone the
                  bar is the ONLY navigation there is: no menu button, no drawer, and the sidebar
                  is desktop-only. Say that before they save, not after. */}
              {navTabs.length === 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 mb-3">
                  Nothing pinned. Saving like this leaves <strong>{user.name}</strong> with no
                  bottom navigation bar on mobile at all — and that bar is the only menu a phone
                  has. Pin at least one tab below.
                </div>
              )}

              {/* Preview of the real bar. With nothing pinned there IS no bar, so drawing Home
                  beside an empty middle would promise a bar the PWA never renders. */}
              <div className="flex items-center gap-1.5 flex-wrap mb-3 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                {navTabs.length === 0 ? (
                  <span className="text-[11px] text-slate-400">
                    No bottom bar renders for this person.
                  </span>
                ) : (
                  <>
                    <Badge variant="default" className="text-[11px]">Home</Badge>
                    {navTabs.map((route) => (
                      <Badge key={route} variant="info" className="text-[11px]">
                        {moduleByRoute(route)?.label || route}
                      </Badge>
                    ))}
                  </>
                )}
              </div>

              {navTabs.length > 0 && (
                <div className="space-y-1.5 mb-3">
                  {navTabs.map((route, i) => {
                    const label = moduleByRoute(route)?.label || route;
                    const permitted = !!moduleByRoute(route);
                    return (
                      <div
                        key={route}
                        className="flex items-center gap-2 bg-white border border-slate-200 rounded-lg px-3 py-1.5"
                      >
                        <span className="text-[11px] font-semibold text-slate-400 w-4 tabular-nums">{i + 1}</span>
                        <span className="flex-1 text-sm text-slate-800 min-w-0">
                          {label}
                          {!permitted && (
                            <span className="text-[11px] text-red-600 ml-1">
                              (role no longer grants this — won&apos;t show)
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          aria-label={`Move ${label} up`}
                          onClick={() => moveNavTab(i, -1)}
                          disabled={i === 0}
                          className="min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30 focus-ring"
                        >
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Move ${label} down`}
                          onClick={() => moveNavTab(i, 1)}
                          disabled={i === navTabs.length - 1}
                          className="min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-30 focus-ring"
                        >
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Unpin ${label}`}
                          onClick={() => removeNavTab(route)}
                          className="min-h-[40px] min-w-[40px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center rounded-md text-red-500 hover:bg-red-50 hover:text-red-700 focus-ring"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {availableNav.length === 0 ? (
                  <p className="text-[11px] text-slate-400">
                    {navTabs.length >= MAX_NAV_TABS
                      ? `Maximum ${MAX_NAV_TABS} tabs selected.`
                      : "No more granted modules to add."}
                  </p>
                ) : (
                  availableNav.map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => addNavTab(m.route!)}
                      disabled={navTabs.length >= MAX_NAV_TABS}
                      className="min-h-[40px] sm:min-h-[34px] text-xs font-medium px-3 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40 focus-ring"
                    >
                      + {m.label}
                    </button>
                  ))
                )}
              </div>
            </div>

            <Button
              type="button"
              onClick={handleSave}
              size="lg"
              disabled={saving}
              className="w-full min-h-[48px] rounded-lg font-semibold bg-[#11633e] hover:bg-[#0d4f31] text-white"
            >
              <Save className="h-4 w-4 mr-2" aria-hidden="true" />
              {saving ? "Saving..." : "Save Changes"}
            </Button>

            {canDelete("team") && currentUserId !== id && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                disabled={deleting}
                className="w-full min-h-[48px] rounded-lg font-medium border-red-300 text-red-700 hover:bg-red-50"
                onClick={async () => {
                  if (!confirm(`Remove ${user.name} from the team?`)) return;
                  setDeleting(true);
                  setError("");
                  try {
                    const res = await fetch(`/api/users/${id}`, { method: "DELETE" }).then((r) =>
                      r.json()
                    );
                    if (res.success) {
                      const d = res.data;
                      setSuccess(d.message);
                      if (d.deleted) setTimeout(() => router.push("/team"), 1500);
                      else if (d.deactivated) {
                        setIsActive(false);
                        setUser((prev) => (prev ? { ...prev, isActive: false } : prev));
                      }
                    } else {
                      setError(res.error || "Failed to remove");
                    }
                  } catch {
                    setError("Network error");
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                <Trash2 className="h-4 w-4 mr-2" aria-hidden="true" />
                {deleting ? "Removing..." : "Remove from Team"}
              </Button>
            )}

            <p className="text-xs text-slate-400 text-center pt-1">
              Member since{" "}
              <span className="tabular-nums">
                {new Date(user.createdAt).toLocaleDateString("en-IN")}
              </span>
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-lg p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500">Role</p>
            <p className="text-sm font-medium text-slate-900 mt-0.5">{user.role?.name || "—"}</p>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.04em] text-slate-500">Member Since</p>
            <p className="text-sm font-medium text-slate-900 tabular-nums mt-0.5">
              {new Date(user.createdAt).toLocaleDateString("en-IN")}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
