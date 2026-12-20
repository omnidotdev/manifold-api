import {
  foreignKey,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { artifactTable } from "lib/db/schema/artifact.table";
import { repositoryTable } from "lib/db/schema/repository.table";
import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Tag table (named references to artifacts).
 */
export const tagTable = pgTable(
  "tag",
  {
    id: generateDefaultId(),
    repositoryId: uuid()
      .notNull()
      .references(() => repositoryTable.id, { onDelete: "cascade" }),
    artifactId: uuid()
      .notNull()
      .references(() => artifactTable.id, { onDelete: "cascade" }),
    name: text().notNull(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex().on(table.repositoryId, table.name),
    index().on(table.repositoryId),
    index().on(table.artifactId),
    // A tag names an artifact of its own repository: every registry read
    // resolves a tag inside the repository it is pulled from
    foreignKey({
      name: "tag_artifact_in_repository_fk",
      columns: [table.artifactId, table.repositoryId],
      foreignColumns: [artifactTable.id, artifactTable.repositoryId],
    }).onDelete("cascade"),
  ],
);

export type InsertTag = InferInsertModel<typeof tagTable>;
export type SelectTag = InferSelectModel<typeof tagTable>;
