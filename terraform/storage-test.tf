# File storage for test environments: Blob through blobfuse2, as in production,
# but in an account of its own, so test never touches prod files, backups or
# state. No versioning or geo-redundancy: test data is disposable.
resource "azurerm_storage_account" "test" {
  name                            = "phisteststorage"
  resource_group_name             = azurerm_resource_group.phis.name
  location                        = azurerm_resource_group.phis.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = false
}

# The blob CSI driver creates containers as the control-plane identity and mounts
# them as the kubelet identity; both need the same two roles as on the prod account.
resource "azurerm_role_assignment" "test_storage" {
  for_each = {
    for pair in setproduct(
      ["control-plane", "kubelet"],
      ["Storage Blob Data Contributor", "Storage Account Key Operator Service Role"],
    ) : "${pair[0]} ${pair[1]}" => { identity = pair[0], role = pair[1] }
  }

  scope                = azurerm_storage_account.test.id
  role_definition_name = each.value.role
  principal_id = (each.value.identity == "kubelet"
    ? azurerm_kubernetes_cluster.phis.kubelet_identity[0].object_id
  : azurerm_kubernetes_cluster.phis.identity[0].principal_id)
}
