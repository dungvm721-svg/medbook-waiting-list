const { httpError } = require("../errors");

const MAX_PG_INT4 = 2147483647;

function toInt(value, fallback = null) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) ? number : fallback;
}

function toPositiveInt(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= MAX_PG_INT4 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const number = Number(value.trim());
    return Number.isSafeInteger(number) && number >= 1 && number <= MAX_PG_INT4 ? number : null;
  }
  return null;
}

function required(value, name) {
  if (value === undefined || value === null || value === "") {
    throw httpError(400, `Thiếu ${name}`);
  }
  return value;
}

module.exports = { toInt, toPositiveInt, required };
