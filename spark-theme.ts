// Shared presentation tokens. No account, message, or network state is stored here.
export const spark = {
  blue: { light: '#006DDA', dark: '#69B4FF' },
  compose: { light: '#087CF0', dark: '#1686F8' },
  background: { light: '#FFFFFF', dark: '#000000' },
  sidebar: { light: '#F2F2F7', dark: '#1E1E1E' },
  selected: { light: '#F0F4F8', dark: '#2B2B2B' },
  field: { light: '#F0F1F3', dark: '#252527' },
  readerCard: { light: '#F5F5F7', dark: '#1E1E1E' },
  complete: { light: '#347D12', dark: '#72CC26' },
  settingsBackground: { light: '#F2F2F7', dark: '#000000' },
  settingsCard: { light: '#FFFFFF', dark: '#202022' },
  secondary: { light: '#686D75', dark: '#A6AAB1' },
  separator: { light: '#ECEEF1', dark: '#303136' },
  priority: { light: '#B9550A', dark: '#FFB477' },
  priorityBackground: { light: '#FFF6EF', dark: '#30241D' },
} as const
export const sparkAccent = spark.blue
export const accountColors = ['#FF9500', '#C06ADD', '#E800BB', '#7A40F2', '#16B77A', '#A940E5'] as const
