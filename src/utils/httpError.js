'use strict';
// utils/httpError.js
//
// An error a route answers with: the HTTP status, the message and — for what
// a person can run into — a stable `code`. API messages are not translated
// (older ones are Polish, new ones English); the code is what the web and the
// mobile app turn into a text in the user's language. `params` are the
// values such a text needs (the name of a field).

function httpError(status, message, code, params) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (params) err.params = params;
  return err;
}

/** The response body of an error made by `httpError`. */
function errorBody(err) {
  return {
    error: err.message,
    ...(err.code ? { code: err.code } : {}),
    ...(err.params ? { params: err.params } : {}),
  };
}

module.exports = { httpError, errorBody };
