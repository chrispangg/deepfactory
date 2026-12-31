@description('Azure region for DeepFactory deployment')
param location string = resourceGroup().location

@description('Short unique prefix for naming Azure resources')
param namePrefix string = 'specfoundry'

@description('Control Plane container image in ACR')
param controlPlaneImage string

@description('Runner session container image built via deepfactory runners build --push')
param runnerSessionImage string

@description('PostgreSQL Flexible Server admin login')
param pgAdminLogin string = 'specfoundryadmin'

@secure()
@description('PostgreSQL Flexible Server admin password')
param pgAdminPassword string

@secure()
@minLength(16)
@description('Shared secret for signing Better Auth sessions across Control Plane replicas')
param sessionSecret string

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${namePrefix}-identity'
  location: location
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${namePrefix}-logs'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource acaEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${namePrefix}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: replace('${namePrefix}acr', '-', '')
  location: location
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${namePrefix}-kv'
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: replace('${namePrefix}sa', '-', '')
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
  }
}

resource artifactsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${storage.name}/default/factory-artifacts'
  properties: { publicAccess: 'None' }
}

resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2023-06-01-preview' = {
  name: '${namePrefix}-pg'
  location: location
  sku: {
    name: 'Standard_B1ms'
    tier: 'Burstable'
  }
  properties: {
    version: '16'
    administratorLogin: pgAdminLogin
    administratorLoginPassword: pgAdminPassword
    storage: { storageSizeGB: 32 }
  }
}

resource sessionPool 'Microsoft.App/sessionPools@2024-02-02-preview' = {
  name: '${namePrefix}-sessions'
  location: location
  properties: {
    environmentId: acaEnv.id
    poolManagementType: 'Dynamic'
    containerType: 'CustomContainer'
    scaleConfiguration: {
      maxConcurrentSessions: 20
      readySessionInstances: 2
    }
    dynamicPoolConfiguration: {
      lifecycleConfiguration: {
        cooldownPeriodInSeconds: 600
      }
    }
    customContainerTemplate: {
      containers: [
        {
          name: 'runner'
          image: runnerSessionImage
          resources: {
            cpu: json('1.0')
            memory: '2Gi'
          }
        }
      ]
      ingress: {
        targetPort: 8080
      }
    }
  }
}

resource controlPlane 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${namePrefix}-control-plane'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identity.id}': {}
    }
  }
  properties: {
    managedEnvironmentId: acaEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 4310
      }
      secrets: [
        { name: 'session-secret', value: sessionSecret }
      ]
    }
    template: {
      containers: [
        {
          name: 'specfoundry'
          image: controlPlaneImage
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            { name: 'DEEPFACTORY_AUTH_ENABLED', value: 'true' }
            { name: 'DEEPFACTORY_SESSION_SECRET', secretRef: 'session-secret' }
            { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
            { name: 'AZURE_KEY_VAULT_NAME', value: keyVault.name }
            { name: 'AZURE_STORAGE_ACCOUNT', value: storage.name }
            { name: 'AZURE_ACR_REGISTRY', value: acr.properties.loginServer }
            { name: 'ACA_SESSION_POOL_ENDPOINT', value: sessionPool.properties.poolManagementEndpoint }
          ]
        }
      ]
      scale: {
        minReplicas: 1
        maxReplicas: 5
      }
    }
  }
}

output controlPlaneFqdn string = controlPlane.properties.configuration.ingress.fqdn
output sessionPoolEndpoint string = sessionPool.properties.poolManagementEndpoint
output acrLoginServer string = acr.properties.loginServer
