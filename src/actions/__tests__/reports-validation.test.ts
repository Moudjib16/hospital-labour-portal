import { describe, expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
}));

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { createAndPrintReport } from "@/actions/reports";
import { BloodType, OperationType } from "@/generated/prisma/enums";
import { parseDateOnly } from "@/lib/date-utils";

type MockSession = {
  user?: {
    id: string;
    role: string;
    username: string;
    name: string;
  };
} | null;

type MockTx = {
  patient: {
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  labourReport: {
    create: ReturnType<typeof vi.fn>;
  };
};

const mockedAuth = vi.mocked(auth) as unknown as ReturnType<
  typeof vi.fn<() => Promise<MockSession>>
>;

const mockedDb = vi.mocked(db) as unknown as {
  user: {
    findUnique: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn<(fn: (tx: MockTx) => Promise<unknown>) => Promise<unknown>>>;
};

function validReportFormData(overrides: Record<string, string> = {}): FormData {
  const base: Record<string, string> = {
    firstName: "Amina",
    lastName: "Bouzid",
    dateOfBirth: "1994-04-12",
    nationality: "Algérienne",
    bloodType: BloodType.O_POS,
    operationType: OperationType.CESARIAN,
    deliveryDate: "2026-05-01T10:30:00.000Z",
    anesthesiologistFullName: "Dr. Salim Benhamou",
    fullDescription: "Césarienne segmentaire transversale réalisée sous rachianesthésie.",
    ...overrides,
  };
  const formData = new FormData();
  for (const [key, value] of Object.entries(base)) {
    formData.set(key, value);
  }
  return formData;
}

function mockAuthenticatedDoctor(name = "Dr. Brahim Kacem") {
  mockedAuth.mockResolvedValue({
    user: {
      id: "doc-1",
      role: "DOCTOR",
      username: "b.kacem",
      name,
    },
  });
  mockedDb.user.findUnique.mockResolvedValue({
    id: "doc-1",
    name,
    username: "b.kacem",
    role: "DOCTOR",
    isActive: true,
  });
}

describe("Report input validation and creation", () => {
  it("rejects unauthenticated requests and missing doctor accounts", async () => {
    mockedAuth.mockResolvedValueOnce(null);
    expect(await createAndPrintReport(validReportFormData())).toEqual({
      error: "Votre session a expiré, veuillez vous reconnecter.",
    });

    mockedAuth.mockResolvedValueOnce({
      user: {
        id: "missing-doc",
        role: "DOCTOR",
        username: "ghost",
        name: "Dr. Ghost",
      },
    });
    mockedDb.user.findUnique.mockResolvedValueOnce(null);
    expect(await createAndPrintReport(validReportFormData())).toEqual({
      error: "Compte introuvable.",
    });

    expect(mockedDb.$transaction).not.toHaveBeenCalled();
  });

  it("rejects missing required patient and clinical fields", async () => {
    mockAuthenticatedDoctor();

    expect(await createAndPrintReport(validReportFormData({ firstName: "   " }))).toEqual({
      error: "Veuillez renseigner le nom du patient.",
    });
    expect(await createAndPrintReport(validReportFormData({ lastName: "" }))).toEqual({
      error: "Veuillez renseigner le nom du patient.",
    });
    expect(await createAndPrintReport(validReportFormData({ nationality: "" }))).toEqual({
      error: "Veuillez renseigner la nationalité.",
    });
    expect(
      await createAndPrintReport(validReportFormData({ anesthesiologistFullName: "" }))
    ).toEqual({
      error: "Veuillez renseigner le nom de l'anesthésiste.",
    });
    expect(await createAndPrintReport(validReportFormData({ fullDescription: "" }))).toEqual({
      error: "Veuillez renseigner la description complète de l'intervention.",
    });

    expect(mockedDb.$transaction).not.toHaveBeenCalled();
  });

  it("rejects invalid bloodType and operationType values", async () => {
    mockAuthenticatedDoctor();

    expect(await createAndPrintReport(validReportFormData({ bloodType: "X_POS" }))).toEqual({
      error: "Groupe sanguin invalide.",
    });
    expect(
      await createAndPrintReport(validReportFormData({ operationType: "UNKNOWN_OP" }))
    ).toEqual({
      error: "Type d'opération invalide.",
    });

    expect(mockedDb.$transaction).not.toHaveBeenCalled();
  });

  it("rejects invalid dateOfBirth and deliveryDate earlier than dateOfBirth", async () => {
    mockAuthenticatedDoctor();

    expect(await createAndPrintReport(validReportFormData({ dateOfBirth: "" }))).toEqual({
      error: "Veuillez renseigner la date de naissance.",
    });
    expect(
      await createAndPrintReport(validReportFormData({ dateOfBirth: "not-a-date" }))
    ).toEqual({
      error: "La date de naissance est invalide.",
    });
    expect(
      await createAndPrintReport(validReportFormData({ dateOfBirth: "1899-12-31" }))
    ).toEqual({
      error: "La date de naissance est invalide.",
    });
    expect(
      await createAndPrintReport(validReportFormData({ dateOfBirth: "2999-01-01" }))
    ).toEqual({
      error: "La date de naissance est invalide.",
    });
    expect(
      await createAndPrintReport(
        validReportFormData({
          dateOfBirth: "1994-04-12",
          deliveryDate: "1990-01-01",
        })
      )
    ).toEqual({
      error: "La date d'accouchement est antérieure à la date de naissance.",
    });

    expect(mockedDb.$transaction).not.toHaveBeenCalled();
  });

  it("creates patient and report in a transaction for valid form data", async () => {
    mockAuthenticatedDoctor("Dr. Brahim Kacem");

    const tx: MockTx = {
      patient: {
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn(),
        create: vi.fn().mockResolvedValue({ id: "patient-42" }),
      },
      labourReport: {
        create: vi.fn().mockResolvedValue({ id: "report-99" }),
      },
    };

    mockedDb.$transaction.mockImplementationOnce(async (callback) => callback(tx));

    const result = await createAndPrintReport(
      validReportFormData({
        birthPlace: "Mila",
        complications: "Aucune",
      })
    );

    expect(result).toEqual({ id: "report-99" });
    expect(tx.patient.create).toHaveBeenCalledWith({
      data: {
        firstName: "Amina",
        lastName: "Bouzid",
        dateOfBirth: parseDateOnly("1994-04-12"),
        nationality: "Algérienne",
        bloodType: BloodType.O_POS,
        birthPlace: "Mila",
        medicalHistory: null,
      },
      select: { id: true },
    });
    expect(tx.labourReport.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        patientId: "patient-42",
        doctorId: "doc-1",
        operatorFullName: "Dr. Brahim Kacem",
        anesthesiologistFullName: "Dr. Salim Benhamou",
        operationType: OperationType.CESARIAN,
        complications: "Aucune",
      }),
    });
    expect(revalidatePath).toHaveBeenCalledWith("/rapports");
  });
});
