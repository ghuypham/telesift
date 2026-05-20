declare module "input" {
  interface InputModule {
    text(prompt?: string): Promise<string>;
    password(prompt?: string): Promise<string>;
    confirm(prompt?: string): Promise<boolean>;
    select<T = string>(prompt: string, choices: T[]): Promise<T>;
  }
  const input: InputModule;
  export default input;
}
