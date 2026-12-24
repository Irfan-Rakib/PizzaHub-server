import test from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  notFoundHandler,
} from "../src/middleware/errorHandler.js";

test("AppError exposes operational status and code", () => {
  const error = new AppError("Invalid input", 422, "INVALID_INPUT");

  assert.equal(error.message, "Invalid input");
  assert.equal(error.statusCode, 422);
  assert.equal(error.code, "INVALID_INPUT");
  assert.equal(error.isOperational, true);
});

test("notFoundHandler includes method and route", () => {
  let statusCode = null;
  let payload = null;
  const req = {
    method: "GET",
    originalUrl: "/api/missing",
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      payload = body;
      return this;
    },
  };

  notFoundHandler(req, res);

  assert.equal(statusCode, 404);
  assert.equal(payload.success, false);
  assert.equal(payload.message, "Route not found: GET /api/missing");
});
