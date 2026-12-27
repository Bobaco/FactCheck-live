-- Local inspection of the latest recording, including segments still awaiting extraction.
\set QUIET 1
\pset pager off
\pset null '—'
\x on
WITH latest AS (
  SELECT id FROM recording_sessions ORDER BY started_at DESC LIMIT 1
)
SELECT c.quote AS "Твърдение",
       c.statistic->>'year' AS "Година",
       CASE
         WHEN t.id IS NULL THEN 'Няма записан текст'
         WHEN NOT t.extraction_enabled THEN 'Извличането е изключено'
         WHEN t.extracted_at IS NULL AND j.state = 'failed' THEN 'Извличането се провали'
         WHEN t.extracted_at IS NULL AND j.id IS NULL THEN 'Липсва задача за извличане'
         WHEN t.extracted_at IS NULL THEN 'Извличане на твърдения…'
         WHEN c.id IS NULL THEN 'Няма извлечени твърдения'
         WHEN v.status = 'failed' THEN 'Техническа грешка при проверката'
         WHEN v.status IS NULL THEN 'Проверката предстои'
         WHEN v.reason = 'missing_country' THEN 'Липсва държава. България е само за справка.'
         WHEN v.reason = 'uncertain_wording' THEN 'Неясен текст. Само за справка.'
         WHEN v.reason = 'approximate_match' THEN 'Близко до официалната стойност'
         WHEN v.reason = 'approximate_difference' THEN 'Приблизителна стойност. Без категорична оценка.'
         WHEN v.reason = 'rounded_match' THEN 'Съвпада след закръгляне'
         WHEN v.reason = 'flagged_value' THEN 'Стойност с бележка. Само за справка.'
         WHEN v.reason = 'missing_value' THEN 'Няма публикувана стойност'
         WHEN v.verdict = 'SUPPORTED' THEN 'Подкрепено'
         WHEN v.verdict = 'REFUTED' THEN 'Опровергано'
         ELSE 'Недостатъчно данни за проверка'
       END AS "Резултат",
       (v.evidence->>'value') || CASE c.statistic->>'unit' WHEN 'percent' THEN '%' ELSE ' души' END
         AS "Евростат (България)",
       abs((c.statistic->>'value')::numeric - (v.evidence->>'value')::numeric) ||
         CASE c.statistic->>'unit' WHEN 'percent' THEN ' процентни пункта' ELSE ' души' END AS "Разлика",
       CASE v.evidence->>'flags' WHEN 'b' THEN 'Прекъсване на статистическия ред (b). Данните между години може да не са съпоставими.'
         ELSE v.evidence->>'flags' END AS "Бележка на Евростат"
FROM latest l
LEFT JOIN transcript_segments t ON t.session_id = l.id
LEFT JOIN pgboss.job j ON j.name = 'extract-claims' AND j.id = t.id
LEFT JOIN claims c ON c.segment_id = t.id
LEFT JOIN claim_verifications v ON v.claim_id = c.id
WHERE c.id IS NOT NULL OR t.extracted_at IS NULL OR (t.sequence = 1 AND NOT EXISTS (
  SELECT 1 FROM transcript_segments s LEFT JOIN claims a ON a.segment_id = s.id
  WHERE s.session_id = l.id AND (a.id IS NOT NULL OR s.extracted_at IS NULL)
))
ORDER BY t.sequence, c.start_offset;
