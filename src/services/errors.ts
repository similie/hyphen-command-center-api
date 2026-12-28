import { TypeORMError } from "@similie/ellipsies";

/**
 * A failed save carries the command and the whole record, secrets included.
 * The library sends errors as JSON, so this is what people get instead.
 */
export const hideDatabaseDetails = () => {
  (TypeORMError.prototype as any).toJSON = function (this: Error) {
    console.error("Database error:", this.message);
    return {
      name: "DatabaseError",
      message: "The database refused this. The server log says why.",
    };
  };
};
