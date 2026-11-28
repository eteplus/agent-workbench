export type UserPromptPort = {
  hasUI?: boolean;
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    select?(title: string, options: string[]): Promise<string | undefined>;
    input?(title: string, placeholder?: string): Promise<string | undefined>;
  };
};
