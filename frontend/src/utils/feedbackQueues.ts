export const isFeedbackQueue = (key: unknown) => key === "WEBSUPPORT" || key === "ACHIEVEMENTS";
export const isReservedQueue = (key: unknown) => key === "KKR" || isFeedbackQueue(key);
