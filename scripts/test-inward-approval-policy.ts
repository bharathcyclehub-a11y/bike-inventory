// @ts-nocheck — Node 24 native TS runner uses explicit .ts extension
import assert from "node:assert/strict";
import test from "node:test";
import { canApproveInwardByPolicy } from "../src/lib/approvals/inward-policy.ts";

const BCH_WH = { id: "wh-bch", name: "BCH Warehouse", code: "BCH_WAREHOUSE", storeId: "store-bch" };
const BCC_WH = { id: "wh-bcc", name: "BCC Warehouse", code: "BCC_WAREHOUSE", storeId: "store-bcc" };

const BCH_MANAGER_SCOPE = {
  storeIds: ["store-bch"],
  warehouseIds: ["wh-bch"],
  warehouseStoreIds: ["store-bch"],
};

const GLOBAL_ADMIN_SCOPE = {
  storeIds: [],
  warehouseIds: [],
  warehouseStoreIds: [],
};

test("Admin-created inward -> Warehouse Manager (assigned warehouse) can approve", () => {
  const res = canApproveInwardByPolicy({
    actorId: "majahid",
    hasInboundApproveGrant: true,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "admin-1",
    targetWarehouse: BCH_WH,
  });
  assert.deepEqual(res, { ok: true });
});

test("Accounts-created inward -> Warehouse Manager (assigned warehouse) can approve", () => {
  const res = canApproveInwardByPolicy({
    actorId: "majahid",
    hasInboundApproveGrant: true,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "accounts-ranjitha",
    targetWarehouse: BCH_WH,
  });
  assert.deepEqual(res, { ok: true });
});

test("Staff-created inward -> Warehouse Manager (assigned warehouse) can approve", () => {
  const res = canApproveInwardByPolicy({
    actorId: "majahid",
    hasInboundApproveGrant: true,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "staff-1",
    targetWarehouse: BCH_WH,
  });
  assert.deepEqual(res, { ok: true });
});

test("Manager-created inward -> Authorized different Warehouse Manager or Admin can approve", () => {
  const peerRes = canApproveInwardByPolicy({
    actorId: "manager-2",
    hasInboundApproveGrant: true,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "manager-1",
    targetWarehouse: BCH_WH,
  });
  assert.deepEqual(peerRes, { ok: true });

  const adminRes = canApproveInwardByPolicy({
    actorId: "admin-1",
    hasInboundApproveGrant: true,
    actorScope: GLOBAL_ADMIN_SCOPE,
    createdById: "manager-1",
    targetWarehouse: BCH_WH,
  });
  assert.deepEqual(adminRes, { ok: true });
});

test("Cross-warehouse approval is rejected", () => {
  const res = canApproveInwardByPolicy({
    actorId: "majahid",
    hasInboundApproveGrant: true,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "admin-1",
    targetWarehouse: BCC_WH,
  });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "CROSS_WAREHOUSE");
});

test("Unauthorized staff without inbound.approve is rejected", () => {
  const res = canApproveInwardByPolicy({
    actorId: "staff-no-grant",
    hasInboundApproveGrant: false,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "admin-1",
    targetWarehouse: BCH_WH,
  });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.code, "NO_PERMISSION");
});

test("Self-approval is strictly blocked for both Manager and Admin", () => {
  const mgrSelf = canApproveInwardByPolicy({
    actorId: "majahid",
    hasInboundApproveGrant: true,
    actorScope: BCH_MANAGER_SCOPE,
    createdById: "majahid",
    targetWarehouse: BCH_WH,
  });
  assert.equal(mgrSelf.ok, false);
  if (!mgrSelf.ok) assert.equal(mgrSelf.code, "SELF_APPROVAL");

  const adminSelf = canApproveInwardByPolicy({
    actorId: "admin-1",
    hasInboundApproveGrant: true,
    actorScope: GLOBAL_ADMIN_SCOPE,
    createdById: "admin-1",
    targetWarehouse: BCH_WH,
  });
  assert.equal(adminSelf.ok, false);
  if (!adminSelf.ok) assert.equal(adminSelf.code, "SELF_APPROVAL");
});
