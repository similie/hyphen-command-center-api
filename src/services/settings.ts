/** Values that were printed in a README or in the code, so anyone knows them. */
const PUBLISHED = [
  "replace_with_strong_secret",
  "MySuperSecret",
  "your-session-secret",
  "your_jwt_secret",
];

/** Stops the API from starting without the settings that keep it safe. */
export const checkSettings = () => {
  const { JWT_CLIENT_SECRET, ENV_SECRET_KEY } = process.env;
  if (!JWT_CLIENT_SECRET?.trim()) {
    throw new Error(
      "JWT_CLIENT_SECRET is missing. Set it to the same long random value here and in Command Center.",
    );
  }
  if (PUBLISHED.includes(JWT_CLIENT_SECRET)) {
    console.warn(
      "⚠️  JWT_CLIENT_SECRET is an example that anyone can read. Replace it here and in Command Center. Everyone signs in again once.",
    );
  }
  // This one only warns, because a new key can't read what is already saved.
  if (!ENV_SECRET_KEY) {
    console.warn(
      "⚠️  ENV_SECRET_KEY is missing, so the saved secrets of forwarders and connections are protected with a key that anyone can read. Set 32 random characters, then enter those secrets again.",
    );
  } else if (ENV_SECRET_KEY.length !== 32) {
    console.warn(
      "⚠️  ENV_SECRET_KEY needs exactly 32 characters. The secrets of forwarders and connections can't be saved or read with this one.",
    );
  }
};
