import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({
  db: {
    $queryRawUnsafe: vi.fn(),
  },
}));

import { db } from "@/lib/db";
import { OperationType } from "@/generated/prisma/enums";
import { cleanTerms, REPORT_PAGE_SIZE, searchReports } from "@/lib/search";

const mockedQueryRaw = vi.mocked(db.$queryRawUnsafe) as unknown as ReturnType<
  typeof vi.fn<(...args: unknown[]) => Promise<unknown>>
>;

describe("French tsvector full-text search", () => {
  it("preserves French accented letters and digits while stripping punctuation", () => {
    expect(cleanTerms("  césarienne; d'urgence! -- HSTA 2026 œuf ç ")).toEqual([
      "césarienne",
      "durgence",
      "HSTA",
      "2026",
      "œuf",
      "ç",
    ]);
  });

  it("returns an empty response without querying PostgreSQL for blank or symbol-only input", async () => {
    expect(await searchReports("", 1)).toEqual({
      results: [],
      total: 0,
      totalPages: 1,
    });
    expect(await searchReports("   ", 1)).toEqual({
      results: [],
      total: 0,
      totalPages: 1,
    });
    expect(await searchReports("!!! --- ;;; () * & |", 1)).toEqual({
      results: [],
      total: 0,
      totalPages: 1,
    });

    expect(mockedQueryRaw).not.toHaveBeenCalled();
  });

  it("runs parameterized French tsvector, unaccent, and ts_headline queries and maps rows", async () => {
    mockedQueryRaw
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([
        {
          id: "rep-1",
          firstName: "Amina",
          lastName: "Bouzid",
          dateOfBirth: "1994-04-12T00:00:00.000Z",
          operationType: OperationType.CESARIAN,
          deliveryDate: "2026-05-01T08:00:00.000Z",
          operatorFullName: "Dr. Brahim Kacem",
          snippet: "<mark>Cesarienne</mark> en urgence avec extraction",
        },
      ]);

    const response = await searchReports("césarienne; urgence!", 1);

    expect(mockedQueryRaw).toHaveBeenCalledTimes(2);

    const [countSql, countParam] = mockedQueryRaw.mock.calls[0];
    expect(countSql).toContain("to_tsvector('french', unaccent(");
    expect(countSql).toContain("plainto_tsquery('french', unaccent($1))");
    expect(countSql).not.toContain("césarienne");
    expect(countParam).toBe("césarienne & urgence");

    const [rowsSql, queryParam, limitParam, offsetParam] = mockedQueryRaw.mock.calls[1];
    expect(rowsSql).toContain(
      "ts_headline('french', unaccent("
    );
    expect(rowsSql).toContain("StartSel=<mark>, StopSel=</mark>");
    expect(rowsSql).toContain("ts_rank_cd(");
    expect(rowsSql).toContain("LIMIT $2 OFFSET $3");
    expect(queryParam).toBe("césarienne & urgence");
    expect(limitParam).toBe(REPORT_PAGE_SIZE);
    expect(offsetParam).toBe(0);

    expect(response).toEqual({
      total: 1,
      totalPages: 1,
      results: [
        {
          id: "rep-1",
          firstName: "Amina",
          lastName: "Bouzid",
          dateOfBirth: new Date("1994-04-12T00:00:00.000Z"),
          operationType: OperationType.CESARIAN,
          deliveryDate: new Date("2026-05-01T08:00:00.000Z"),
          operatorFullName: "Dr. Brahim Kacem",
          snippet: "<mark>Cesarienne</mark> en urgence avec extraction",
        },
      ],
    });
  });

  it("computes totalPages and clamps out-of-range page numbers", async () => {
    mockedQueryRaw
      .mockResolvedValueOnce([{ total: 45 }])
      .mockResolvedValueOnce([]);

    const highPage = await searchReports("rachianesthésie", 99);
    expect(highPage.totalPages).toBe(3);
    expect(mockedQueryRaw.mock.calls[1][2]).toBe(REPORT_PAGE_SIZE);
    expect(mockedQueryRaw.mock.calls[1][3]).toBe(2 * REPORT_PAGE_SIZE);

    mockedQueryRaw
      .mockResolvedValueOnce([{ total: 45 }])
      .mockResolvedValueOnce([]);

    const lowPage = await searchReports("rachianesthésie", 0);
    expect(lowPage.totalPages).toBe(3);
    expect(mockedQueryRaw.mock.calls[3][2]).toBe(REPORT_PAGE_SIZE);
    expect(mockedQueryRaw.mock.calls[3][3]).toBe(0);
  });
});
