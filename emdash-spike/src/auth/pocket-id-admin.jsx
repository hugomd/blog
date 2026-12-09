import React from 'react';
import { LinkButton } from '@cloudflare/kumo';

export function LoginButton() {
  return <LinkButton href="/_emdash/api/auth/pocket-id" variant="outline" className="w-full justify-center">Sign in with Pocket ID</LinkButton>;
}
