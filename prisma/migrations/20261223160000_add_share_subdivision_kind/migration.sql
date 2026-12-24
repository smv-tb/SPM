-- A new enum value cannot be used in the transaction that adds it, so it has a
-- migration of its own; the columns and rules follow in `_add_share_subdivision`.
ALTER TYPE "ShareEventKind" ADD VALUE 'SUBDIVISION';
