import { prisma } from "@/lib/prisma";
import { CustomFieldModule } from "@prisma/client";

export function parseCustomFieldValue(
  fieldType: string,
  value: {
    valueString: string | null;
    valueNumber: unknown;
    valueDate: Date | null;
    valueBoolean: boolean | null;
    valueJson: unknown;
  }
): unknown {
  switch (fieldType) {
    case "TEXT":
    case "SELECT":
      return value.valueString ?? null;
    case "NUMBER": {
      if (value.valueNumber === null || value.valueNumber === undefined) return null;
      const num =
        typeof (value.valueNumber as { toNumber?: () => number }).toNumber === "function"
          ? (value.valueNumber as { toNumber: () => number }).toNumber()
          : Number(value.valueNumber);
      return Number.isFinite(num) ? num : null;
    }
    case "DATE":
      return value.valueDate ?? null;
    case "BOOLEAN":
      return value.valueBoolean ?? null;
    case "MULTI_SELECT":
      return value.valueJson ?? null;
    default:
      return value.valueString ?? value.valueJson ?? null;
  }
}

export async function getEntityCustomFields(
  projectId: string,
  module: CustomFieldModule,
  entityId: string
): Promise<Record<string, unknown>> {
  const definitions = await prisma.customFieldDefinition.findMany({
    where: { projectId, module },
    orderBy: { orderIndex: "asc" },
    include: {
      values: {
        where: { entityId },
        take: 1,
      },
    },
  });

  const result: Record<string, unknown> = {};
  for (const def of definitions) {
    const val = def.values[0];
    result[def.name] = val
      ? parseCustomFieldValue(def.fieldType, val)
      : def.defaultValue ?? null;
  }
  return result;
}
