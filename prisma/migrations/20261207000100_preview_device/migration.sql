ALTER TABLE "OrderProposal" ADD COLUMN "deviceId" TEXT;

UPDATE "AiMessage" AS message
SET "cards" = (
  SELECT jsonb_agg(
    CASE WHEN card.item->>'kind' = 'preview' AND jsonb_typeof(card.item#>'{data,preview}') = 'object'
      THEN jsonb_set(jsonb_set(card.item, '{data,preview,confirmToken}', 'null'), '{data,preview,canConfirm}', 'false')
      ELSE card.item
    END ORDER BY card.position
  )
  FROM jsonb_array_elements(message."cards") WITH ORDINALITY AS card(item, position)
)
WHERE jsonb_typeof(message."cards") = 'array'
  AND message."cards" @> '[{"kind":"preview"}]';
