/** JSON-safe serialization: BigInt -> number, Date -> ISO string. */
export function serialize<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, v) => {
      if (typeof v === 'bigint') {
        if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
          return v.toString();
        }
        return Number(v);
      }
      return v;
    }),
  ) as T;
}

export function applyPagination(pageRaw?: number | string, limitRaw?: number | string) {
  const page = Math.max(1, Number(pageRaw ?? 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(limitRaw ?? 20) || 20));
  return { page, limit, skip: (page - 1) * limit, take: limit };
}

export function paged<T>(items: T[], total: number, page: number, limit: number) {
  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNext: page * limit < total,
    },
  };
}
