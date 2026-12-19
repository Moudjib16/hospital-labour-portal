import { describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("bcryptjs", () => ({
  hash: vi.fn(async () => "hashed-password"),
}));

import { auth } from "@/auth";
import { authConfig } from "@/auth.config";
import { db } from "@/lib/db";
import { createUser, toggleUserStatus, updateUser } from "@/actions/users";
import { Role } from "@/generated/prisma/enums";

type MockSession = {
  user?: {
    id: string;
    role: string;
    username: string;
    name: string;
  };
} | null;

type UserRecord = {
  id: string;
  username: string;
  name: string;
  passwordHash: string;
  role: Role;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

const mockedAuth = vi.mocked(auth) as unknown as ReturnType<
  typeof vi.fn<() => Promise<MockSession>>
>;

const mockedDb = vi.mocked(db) as unknown as {
  user: {
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};

function makeFormData(entries: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(entries)) {
    formData.set(key, value);
  }
  return formData;
}

function makeUser(overrides: Partial<UserRecord> = {}): UserRecord {
  return {
    id: "user-1",
    username: "admin",
    name: "Admin",
    passwordHash: "hash",
    role: Role.ADMIN,
    isActive: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("RBAC guards", () => {
  it("authorizes only authenticated sessions in authConfig", () => {
    const request = {} as NextRequest;

    expect(
      authConfig.callbacks.authorized({
        auth: null,
        request,
      })
    ).toBe(false);

    expect(
      authConfig.callbacks.authorized({
        auth: {
          user: {
            id: "doc-1",
            role: Role.DOCTOR,
            username: "b.kacem",
            name: "Dr. Brahim Kacem",
          },
          expires: "2099-01-01T00:00:00.000Z",
        },
        request,
      })
    ).toBe(true);
  });

  it("rejects unauthenticated and non-admin callers in createUser", async () => {
    const validForm = makeFormData({
      username: "new.doc",
      name: "Dr. New",
      password: "strong-password",
      role: Role.DOCTOR,
    });

    mockedAuth.mockResolvedValueOnce(null);
    const unauthResult = await createUser({}, validForm);
    expect(unauthResult).toEqual({
      error: "Votre session a expiré, veuillez vous reconnecter.",
    });

    mockedAuth.mockResolvedValueOnce({
      user: {
        id: "doc-1",
        role: Role.DOCTOR,
        username: "b.kacem",
        name: "Dr. Brahim Kacem",
      },
    });
    const doctorResult = await createUser({}, validForm);
    expect(doctorResult).toEqual({
      error: "Accès réservé aux administrateurs.",
    });

    expect(mockedDb.user.create).not.toHaveBeenCalled();
  });

  it("validates fields, password length, role, and uniqueness in createUser", async () => {
    mockedAuth.mockResolvedValue({
      user: {
        id: "admin-1",
        role: Role.ADMIN,
        username: "admin",
        name: "Admin",
      },
    });

    expect(
      await createUser(
        {},
        makeFormData({ username: "", name: "Dr. X", password: "password123", role: Role.DOCTOR })
      )
    ).toEqual({ error: "Veuillez renseigner tous les champs obligatoires." });

    expect(
      await createUser(
        {},
        makeFormData({ username: "doc.x", name: "Dr. X", password: "short", role: Role.DOCTOR })
      )
    ).toEqual({ error: "Le mot de passe doit contenir au moins 8 caractères." });

    expect(
      await createUser(
        {},
        makeFormData({ username: "doc.x", name: "Dr. X", password: "password123", role: "SUPERADMIN" })
      )
    ).toEqual({ error: "Rôle invalide." });

    mockedDb.user.findUnique.mockResolvedValueOnce(makeUser({ username: "doc.x" }));
    expect(
      await createUser(
        {},
        makeFormData({ username: "doc.x", name: "Dr. X", password: "password123", role: Role.DOCTOR })
      )
    ).toEqual({ error: "Ce nom d'utilisateur est déjà utilisé." });

    expect(mockedDb.user.create).not.toHaveBeenCalled();
  });

  it("enforces RBAC, self-demotion guard, and last-admin guard in updateUser", async () => {
    mockedAuth.mockResolvedValueOnce({
      user: {
        id: "doc-1",
        role: Role.DOCTOR,
        username: "b.kacem",
        name: "Dr. Brahim Kacem",
      },
    });
    expect(
      await updateUser(
        {},
        makeFormData({ id: "admin-1", name: "Admin", role: Role.DOCTOR })
      )
    ).toEqual({ error: "Accès réservé aux administrateurs." });

    mockedAuth.mockResolvedValue({
      user: {
        id: "admin-1",
        role: Role.ADMIN,
        username: "admin",
        name: "Admin",
      },
    });

    mockedDb.user.findUnique.mockResolvedValueOnce(makeUser({ id: "admin-1", role: Role.ADMIN }));
    expect(
      await updateUser(
        {},
        makeFormData({ id: "admin-1", name: "Admin", role: Role.DOCTOR })
      )
    ).toEqual({ error: "Vous ne pouvez pas modifier votre propre rôle." });

    mockedDb.user.findUnique.mockResolvedValueOnce(makeUser({ id: "admin-2", role: Role.ADMIN }));
    mockedDb.user.findMany.mockResolvedValueOnce([{ id: "admin-2" }]);
    expect(
      await updateUser(
        {},
        makeFormData({ id: "admin-2", name: "Admin 2", role: Role.DOCTOR })
      )
    ).toEqual({ error: "Impossible de rétrograder le dernier administrateur actif." });

    expect(mockedDb.user.update).not.toHaveBeenCalled();
  });

  it("enforces RBAC, self-deactivation guard, and last-admin guard in toggleUserStatus", async () => {
    mockedAuth.mockResolvedValueOnce({
      user: {
        id: "doc-1",
        role: Role.DOCTOR,
        username: "b.kacem",
        name: "Dr. Brahim Kacem",
      },
    });
    expect(
      await toggleUserStatus({}, makeFormData({ id: "admin-2", active: "false" }))
    ).toEqual({ error: "Accès réservé aux administrateurs." });

    mockedAuth.mockResolvedValue({
      user: {
        id: "admin-1",
        role: Role.ADMIN,
        username: "admin",
        name: "Admin",
      },
    });

    expect(
      await toggleUserStatus({}, makeFormData({ id: "admin-1", active: "false" }))
    ).toEqual({ error: "Vous ne pouvez pas désactiver votre propre compte." });

    mockedDb.user.findUnique.mockResolvedValueOnce(
      makeUser({ id: "admin-2", role: Role.ADMIN, isActive: true })
    );
    mockedDb.user.findMany.mockResolvedValueOnce([{ id: "admin-2" }]);
    expect(
      await toggleUserStatus({}, makeFormData({ id: "admin-2", active: "false" }))
    ).toEqual({ error: "Impossible de désactiver le dernier administrateur actif." });

    expect(mockedDb.user.update).not.toHaveBeenCalled();
  });
});
