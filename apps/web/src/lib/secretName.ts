/**
 * The secret-name rule, the same as apps/api/src/secrets.ts SECRET_NAME and the pack schema's webhook
 * `secret` field (packages/packs/src/schema.ts): 3 to 64 lowercase letters, digits and dashes, starting
 * with a letter. Used by the Secrets page and the tool editor's secret picker.
 */
export const SECRET_NAME = /^[a-z][a-z0-9-]{2,63}$/;
