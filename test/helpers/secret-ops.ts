// The secret channel operations (contract 1.25), written out here rather than taken from the code: tool-set tests
// compare against this list. REST only, and in every principal's tool set (the pair rule decides each call).
export const SECRET_REST_OPS: readonly string[] = ['secret_ack', 'secret_cancel', 'secret_get', 'secret_list', 'secret_open', 'secret_send', 'secret_wait'];
/** The ones with effect `write` (catalog's write list). */
export const SECRET_WRITE_OPS: readonly string[] = ['secret_ack', 'secret_cancel', 'secret_open', 'secret_send'];
