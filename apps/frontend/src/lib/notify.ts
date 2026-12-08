import { notifications } from '@mantine/notifications'

export const notifyError = (error: Error) => notifications.show({ color: 'red', title: 'Request failed', message: error.message })

export const notifySuccess = (message: string, title?: string) => notifications.show({ color: 'teal', title, message })
