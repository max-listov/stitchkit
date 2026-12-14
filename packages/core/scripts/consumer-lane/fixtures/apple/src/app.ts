import { type AppleOidcIdentity, createAppleOidcClient } from 'stitchkit/apple';

const identity: AppleOidcIdentity = {
  subject: 'consumer-fixture',
  audience: 'com.example.app',
  email: 'fixture@example.com',
};

void createAppleOidcClient;
void identity;
