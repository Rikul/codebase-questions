export interface Provider {
  complete(prompt: string): string;
}

export class EchoProvider implements Provider {
  complete(prompt: string) {
    return prompt;
  }
}

export function ask(p: Provider) {
  return p.complete('hi');
}
