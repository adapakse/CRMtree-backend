'use strict';

// An OAuth protocol error (RFC 6749 §5.2): `code` goes to the client as `error`.
class OAuthError extends Error {
  constructor(code, description, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }

  toJSON() {
    return { error: this.code, error_description: this.message };
  }
}

module.exports = { OAuthError };
