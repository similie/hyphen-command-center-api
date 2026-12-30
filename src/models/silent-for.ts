/** How long a device "d" with the profile "p" may be silent, for a query. */
export const SILENT_FOR = `make_interval(mins => COALESCE(NULLIF("p"."offline", 0), 15))`;
