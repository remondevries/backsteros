-- OS-227: Dennis's trainer key may read Apple Health data. Read-only.
UPDATE api_keys
SET scopes = array_append(scopes, 'health:read'), updated_at = NOW()
WHERE id = 'v5MWl3raK2tzrP15qs2jC'
  AND contact_id = '8nu0s9RctY97Vm9AbhLkK'
  AND revoked_at IS NULL
  AND NOT ('health:read' = ANY (scopes));
